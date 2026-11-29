// Agent/shell sandboxes under podman: each session is a `podman run --rm -it`
// running in the session's PTY, so the container lives exactly as long as that
// process (DirectSession.destroy() SIGTERMs it, which makes podman stop it).
import { existsSync } from 'fs';
import { AGENTS_MOUNT } from './agents.js';
import { IMAGE_PLACEHOLDER, prepareSandbox, sandboxCommand } from './sandbox.js';

// app-entrypoint.sh makes /dev/kvm usable by rootless podman when the host has it.
export function capabilities() {
  return { kvm: existsSync('/dev/kvm'), gpu: false, userns: true };
}

// The `podman run` argv for a session spec (agent-cli.js sessionSpec), with
// IMAGE_PLACEHOLDER as the image.
//
// `--init` makes podman's catatonit PID 1 instead of the agent CLI. Orphans
// (e.g. headless Chrome helpers whose launcher exited) are reparented to PID 1,
// and the agent CLIs never reap children they didn't spawn, so without an init
// they piled up as <defunct> zombies for the life of the sandbox.
export function runArgv(spec, repoPath, caps = capabilities()) {
  return [
    'podman', 'run', '--rm', '-it', '--init',
    '-v', `${repoPath}:/project`,
    '-v', '/claudeconfig:/claudeconfig',
    ...AGENTS_MOUNT,
    ...spec.passEnv.flatMap(name => ['--env', name]),
    ...Object.entries(spec.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    ...(caps.kvm ? ['--device', '/dev/kvm'] : []),
    '-w', '/project',
    IMAGE_PLACEHOLDER,
    ...spec.argv,
  ];
}

// The argv for the session's PTY, building the project's sandbox image first
// (inside the PTY, so the output shows in the tab) when it isn't cached yet.
export async function sessionCommand({ repoPath, spec }) {
  const sandbox = await prepareSandbox(repoPath);
  return { command: sandboxCommand(sandbox, runArgv(spec, repoPath)), image: sandbox.image };
}

// Nothing outlives its PTY under podman, so once the sessions themselves are
// destroyed there is nothing left to clean up.
export async function destroySessions() {}
