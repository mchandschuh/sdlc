# BUG: work-item.json missing causes work-item-request.md failure pre-commit

#Details

When there's no work-item.json but we're editing work-item-request.md we're seeing a validation
failure due to a missing work-item.json.

IF work-item-request.md is the only document under a work item directory, that's not a failure
condition to edit work-item-request.md