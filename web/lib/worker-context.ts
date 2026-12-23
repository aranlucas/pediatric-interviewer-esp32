// Resolve bindings inside the request so Node tests can inject their own environment.
export function workerContext() {
  return import("cloudflare:workers");
}
