# Sample documents

Everything in this folder is made up: the companies, people, addresses, order numbers, VINs and prices. Phone
numbers are in the reserved fictional 555-01xx range, email addresses use the reserved `.example` domain, and every
page says so in its footer.

| File                | What it is                                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `01` to `07` `.pdf` | Seven load documents in three layouts, drawn by `scripts/make-samples.ts` from the data in `scripts/sample-data.ts`. |
| `08`, `09` `.eml`   | Two raw emails that carry those PDFs as attachments, one with a signature image beside the PDF.                      |
| `expected/*.json`   | The right answer for each PDF: the values it was drawn from.                                                         |
| `recorded/*.json`   | One saved model answer per PDF, named by the PDF's SHA-256.                                                          |
| `index.json`        | The list the page shows, with a line on what each sample is for.                                                     |

## Why the documents are generated

Each PDF is drawn from known values, so the right reading is known exactly and an answer can be scored field by field
with no judge and no partial credit (`npm run eval`). The generator's output is byte-for-byte repeatable, which is
what lets a recording be found by the file's hash.

The documents are written to be awkward in the ways real ones are: dates printed three different ways, a customer
price next to the carrier pay, a contact person next to the business name, a VIN with one wrong character, a delivery
date before the pickup date.

## How the recordings were captured

The seven files in `recorded/` are real model answers, captured on 2026-12-06. Claude Haiku 5.5 read each PDF with
this repository's prompt (`src/extract/prompt.ts`) and field list (`src/schema.ts`). The capture ran through Claude
Code, not through `src/extract/anthropic.ts`, so the answers are genuine but that API path was not the one exercised.

To capture them again through the API (this spends money):

```sh
ant auth login          # or set ANTHROPIC_API_KEY
npm run record
npm run eval
```

If you change a sample, run `npm run samples`, then record again: a changed PDF has a new hash, and offline mode has
no answer for it until you do. A test fails if a recording and its PDF fall out of step.
