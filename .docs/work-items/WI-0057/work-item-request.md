# BUG: work-item validate parses request text as sdlc references

## Details

`sdlc work-item validate` treats any string value that starts with `#` as an sdlc reference. A request copied
into work-item.json `request.text` usually starts with a Markdown heading (for example `## Details`), so
validation fails with "No registered reference schema matched the supplied reference." WI-0043 is invalid on
master for this reason, and WI-0044/WI-0055 had to drop their leading heading line to validate.

work-item-request.md has no schema yet; its general form is `<title><line-break><line-break><request body>`.
Neither work-item-request.md nor its copy in work-item.json `request.text` requires sdlc reference
resolution or validation. Give request content special handling in `work-item validate`: do not discover,
validate, or resolve references inside work-item-request.md or inside `request.text`, while every other
work-item and task field keeps its current reference validation.
