// The real interviewer Worker, unable to call the paid model or anything else outside this machine.
import { tryOutside } from "../../../shared/test/guard-worker";
import server from "../../src/index";

export * from "../../src/index";

export default {
  fetch(request, env, context) {
    return new URL(request.url).pathname === "/verify/outside"
      ? tryOutside()
      : server.fetch(request, env, context);
  },
} satisfies ExportedHandler<Env>;
