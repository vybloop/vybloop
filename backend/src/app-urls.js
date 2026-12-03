// Where a published app is reached. By default the UI links to the host port
// on Loop's own host. With LOOP_APP_URL_TEMPLATE set, each port gets a URL from
// it instead, for setups where something routes hostnames to the stacks'
// Services. Placeholders:
//   {project}  the project id (a workstream's is `<project>--<name>`)
//   {kind}     dev (Run/Stop stacks)
//   {port}     the container port
// e.g. https://{project}.apps.example.com or https://{project}-{port}.apps.example.com.
// Without {port} only the first published port gets a URL.

export function appUrls(projectId, ports, { kind = 'dev', template = process.env.LOOP_APP_URL_TEMPLATE } = {}) {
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
