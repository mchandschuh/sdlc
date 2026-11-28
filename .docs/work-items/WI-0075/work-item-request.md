# Ensure schema-validate passes on schemas directory

# Details

Ensure running schema-validate on all schemas in our directory pass.
If there's failures we don't know what to do with, raise them to the user.
If some of the validation restrictions seem too strict, such as ever field having an example,
we can loosen them if necessary