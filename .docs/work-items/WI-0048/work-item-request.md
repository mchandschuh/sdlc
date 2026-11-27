# sdlc hook precommit testCase correlates w/ test-strategy tasks --request

## Details

sdlc hook precommit testCase provides a return status code and response indicating findings
and remedial actions required to ensure an invariant of this system. WI-0047 provides the
set of added/modified/deleted testCase refs in staged files. This command determines whether
or not the changes are consistent w/ the declared test-strategy file. we're not currently
wiring this up with the actual git hooks dispatch script. this is stay as a cli command
for testing purposes.
