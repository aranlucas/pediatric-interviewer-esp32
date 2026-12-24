# Project rules

- After `pnpm install --frozen-lockfile` (Node 26) and `make setup` (Arduino CLI), run `CI=1 make ci ci-e2e verify-firmware` sequentially, about four minutes. `ci-e2e` needs loopback ports 3000 and 8787; `verify-firmware` needs clang-format, jq and Ruby. No board, secrets or Wokwi token required.
- That excludes hardware, the Wokwi runtime, live providers and real deployments. Simulator success does not validate the physical board.
- Before adding a script file or a package script that runs one, use an existing tool's flag or config, a maintained plugin, a one-line native command, or a test in the existing runner. A custom script is the last resort: its first comment names the native option it couldn't use and why, it has a test, and the PR quotes that comment.
- Prefer a well-maintained library, starting with existing dependencies, over hand-written general-purpose code. A PR says why it adds a dependency, or names the library it passed over and why.
- A new test needs a specific behavior, a credible mistake it catches, and an independently justified expected result. Test contracts, not internal structure, and don't repeat implementation logic in assertions or mocks. Never delete or weaken a failing test to make the suite pass.
