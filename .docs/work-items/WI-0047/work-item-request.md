# Resolve added/modified/deleted testCaseRefs from dif --request

## Details

Add a new sdlc hook command as a facade over future git hook functionality.

This change must support

sdlc hook precommit (a sub command of hook)
sdlc hook precommit testCase (reviews staged files and searches for testCaseRef instances to list added/modified/deleted)



sdlc hook precommit testCase will be expanded in a future work item to support enforcing correlation w/
relevant work-item test-strategy tasks, to ensure the set of testCaseRefs is properly correlated to a task.
This work item is a small step in that direction and is expanded on WI-0048. Do not increase the scope of
this work item.


WI-0047 does NOT wire this up into the actual git hook dispatch mechanism. this functionality remains
accessible via CLI for testing purposes only
