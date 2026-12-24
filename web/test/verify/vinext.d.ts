// vinext generates this module and ships no types for it.
declare module "virtual:vinext-worker-entry" {
  const handler: Required<Pick<ExportedHandler<Env>, "fetch">>;
  export default handler;
}
