// Import this first in a Worker's entry, so that no other module can keep the real fetch.
import { loopbackOnly, tryOutside } from "./loopback-only";

loopbackOnly();

export { tryOutside };
