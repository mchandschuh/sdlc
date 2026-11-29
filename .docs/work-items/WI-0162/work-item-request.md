---
title: Update work item identifier to support more digits
priority: low
---

# Details

We need to maintain backwards compatibility while allowing for forward growth.
Ideally we can avoid the -need- for prefixed zero characters all together.

So we need to support the following formats:
NN
000NN

of varying's N's and 0's for flexibility.

We need to review all schemas to ensure the validation/regex/formats/examples/etc are all consistent
as part of this work item.


The real need here is we'll eventually hit WI-1000 and we require a work item schema that can support
the growth in work item identifiers