// Where a published app is reached. By default the UI links to the host port
// on Loop's own host. With a URL template set, each port gets a URL from it
// instead, for setups where something routes hostnames to the stacks'
// Services:
//   LOOP_APP_URL_TEMPLATE      dev stacks (Run/Stop)
//   LOOP_RELEASE_URL_TEMPLATE  releases
// Placeholders:
//   {project}  the project id (a workstream's is `<project>--<name>`)
//   {kind}     dev or release
//   {port}     the container port
// e.g. https://dev-{project}.apps.example.com and https://{project}.apps.example.com.
// Without {port} only the first published port gets a URL.

export function appUrls(projectId, ports, { kind = 'dev', template } = {}) {
  template ??= kind === 'release' ? process.env.LOOP_RELEASE_URL_TEMPLATE : process.env.LOOP_APP_URL_TEMPLATE;
  if (!template) return ports;
  const perPort = template.includes('{port}');
  return ports.map((p, i) => (perPort || i === 0)
    ? {
        ...p,
        url: template
          .replaceAll('{project}', projectId)
          .replaceAll('{kind}', kind)
          .replaceAll('{port}', String(p.containerPort)),
      }
    : p);
}
