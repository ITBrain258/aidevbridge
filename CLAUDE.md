# aidevbridge

## Where documents go

Specs, plans and measurement reports live flat under `docs/`. This also holds
for skills that suggest `docs/superpowers/`:

- Specs: `docs/specs/YYYY-MM-DD-<topic>-design.md`
- Plans: `docs/plans/YYYY-MM-DD-<topic>.md`
- Measurement reports: `docs/messungen/messung-YYYY-MM-DD-<topic>.md`, raw
  data in `docs/messungen/fixtures/`
- User guides: `docs/guide/`
- Images: `docs/images/`, made by `scripts/readme-images/render.mjs`

`docs/stand.md` holds the current state and the open points.

## Language

New text in the repository is English: code comments, test titles and
documents. CONTRIBUTING.md says under "Language" what stays German for now,
and under "Comments" what a comment keeps and leaves out.

## Public repository

The repository is public. Details about the machine, accounts and test VMs
don't belong in it: they go to `docs/lokal/`, which `.gitignore` excludes.
The repository uses placeholders.
