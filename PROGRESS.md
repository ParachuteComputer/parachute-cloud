# T-668: Cloud push `at` leak + Core d84cbb79 parity (attempt 35uk2fv8)

## Done
- 87fdae6: pin parachute-core d84cbb79 (engine and door suite), rc.306; red tests in workers/identity/test/push.test.ts.
- e04aa96: push-send.ts `at` takes only a ULID (NOTE_ID, as Core); a read skips the mute check; a mute matches
  muteNames(via, shown) = the app inbox label (Core's sourceLabel rule), the label the push showed, and the raw via.
- Red shown: all three new tests failed before e04aa96; the read test alone fails again when the read skip is removed.
- Typecheck root/identity/vault/packages/push 0; identity shards 3/3 green; vault shards 4/4 green (shard 3 needed a
  rerun: workerd crashed at startup once); root bun test 302 pass, 1 fail (standing spa-build-source, needs ../parachute).
- door-parity.sh could not run locally (sandbox umount fails in this environment); contracts/ and packages/vault/core
  are identical between 462ff004 and d84cbb79, CI runs it.

## Next
- Independent review, PR against door/0.9.
