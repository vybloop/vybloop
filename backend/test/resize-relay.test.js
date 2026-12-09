// The resize relay (src/sandbox/loop-resize.pl): SIGWINCH to the session's
// foreground process group when its terminal's size changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const RELAY = fileURLToPath(new URL('../src/sandbox/loop-resize.pl', import.meta.url));
const has = (cmd, args) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; } };
const perl = has('perl', ['-e', '1']);
const python = has('python3', ['-c', 'import pty']);

test('the relay compiles', { skip: !perl && 'no perl' }, () => {
  execFileSync('perl', ['-c', RELAY], { stdio: 'pipe' });
});

test('the relay ends at once without a session to watch', { skip: !perl && 'no perl' }, () => {
  execFileSync('perl', [RELAY], { timeout: 5000 });
  execFileSync('perl', [RELAY, '999999999'], { timeout: 5000 });
});

// A program on a pty, which counts the SIGWINCHes it gets. The kernel sends
// one per resize by itself here, so the relay's own shows as a second one.
test('a resize is passed on to the terminal\'s foreground program', { skip: (!perl || !python) && 'needs perl and python3' }, async () => {
  const py = `
import os, pty, fcntl, termios, struct, sys, time, signal, subprocess, select
pid, fd = pty.fork()
if pid == 0:
    n = [0]
    def on(*_):
        n[0] += 1
        os.write(1, b'W%d\\n' % n[0])
    signal.signal(signal.SIGWINCH, on)
    os.write(1, b'ready\\n')
    while True: time.sleep(1)
def size(r, c): fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
size(24, 80)
out = b''
while b'ready' not in out: out += os.read(fd, 100)
time.sleep(0.3)  # the first size's own signal, if it came late, is left out
while select.select([fd], [], [], 0)[0]: os.read(fd, 100)
relay = subprocess.Popen(['perl', sys.argv[1], str(pid)], stdin=subprocess.DEVNULL, start_new_session=True)
time.sleep(0.6)
size(40, 120)
time.sleep(1)
os.kill(pid, 9)
os.waitpid(pid, 0)  # reaped: the relay sees it gone and ends
# What the program wrote. The relay holds the terminal open, so no end of file.
out = b''
while select.select([fd], [], [], 0.2)[0]:
    try: chunk = os.read(fd, 100)
    except OSError: break
    if not chunk: break
    out += chunk
relay.wait(timeout=5)
print(out.decode().count('W'))
`;
  const out = execFileSync('python3', ['-c', py, RELAY], { timeout: 15000 }).toString().trim();
  assert.equal(Number(out), 2, 'the kernel\'s signal and the relay\'s, for one resize');
});
