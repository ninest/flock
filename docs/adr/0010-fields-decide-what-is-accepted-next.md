# A Form's fields decide what is accepted next, not what was kept

Owners need to fix a Form after sites start sending to it: rename a field, make a short text field long, or turn a text field into a number. Before this, a field's name and type were fixed, so the only way to change them was to remove the field and add another, which split one column's values across two fields.

A field's settings (its type, Required, Private and max length) now only decide what new Submissions may send. Submissions already kept are never changed. When an old value doesn't fit the field's current type, such as `"7"` kept under a field that is now a number, it stays as it was sent. The dashboard shows it as sent and marks it, the read API returns it unchanged, and the CSV export writes it as it is. Nobody edits a Submission's values. Owners delete a Submission instead, on any Form.

Renaming is the one change that touches kept Submissions. The field's values move to the new name in every Environment, in the same transaction as the rename, so a field's history follows it. Sites must start sending the new name, since the old one is now an unknown field. A field can't take a name the Form has or had, because a removed field's values still sit under its name.

## Considered Options

- **Fixed names and types (before)**: rejected. Remove-and-add loses the link between old and new values.
- **Converting old values on a type change**: rejected. Some conversions lose data (text to number), and a Submission is a record of what was sent.
- **Keeping old names as aliases on a rename**: rejected for now. It would let sites keep sending the old name, but it means more to store and more to explain. Moving the values is simpler, and an owner renames knowing the site has to change too.
