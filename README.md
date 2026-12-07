# ratecon-intake

[![check](https://github.com/lkhadorj/ratecon-intake/actions/workflows/check.yml/badge.svg)](https://github.com/lkhadorj/ratecon-intake/actions/workflows/check.yml)

Reads freight rate confirmations (PDFs, or emails carrying them) with an LLM, checks the reading with plain code,
shows a field-by-field preview of exactly what would change, and writes to Postgres only when a person commits.
What the carrier is paid can never be changed by a document. The database itself refuses the write.

Every load a broker gives a carrier arrives as a PDF by email, and someone retypes it. This is that job done by
software a dispatcher can trust. It never writes what it did not show, and it says what it could not verify.

![The preview: a revised confirmation states a lower rate than the load on file. The details are filled in and the pay is left alone.](docs/preview.png)

_A revised confirmation arrives with a lower rate than the load on file. Eight blank details will be filled. The pay
is shown, flagged and not changed._

## Try it

Needs Node 24 or newer. No API key, no database to install, no Docker.

```sh
git clone https://github.com/lkhadorj/ratecon-intake.git
cd ratecon-intake
npm install
npm run dev        # http://127.0.0.1:4310
```

`npm run dev` starts a throwaway Postgres 18 from `node_modules`, applies the migrations, puts three loads on file
and serves the page. The nine sample documents are read from recorded model answers, so nothing calls an API.

Five samples to click, each showing one decision:

| Sample             | What you see                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------- |
| 04 revised rate    | The document says $1,650, the file says $1,800. Details are filled; pay is not touched.      |
| 02 three vehicles  | One VIN is mistyped on the page. Its check digit fails, so you are told before it is saved.  |
| 05 second leg      | A known order number on a route that continues the first becomes leg 2, not an overwrite.    |
| 03 dispatch sheet  | A load booked by phone gets its nine blank details filled. Nothing that was on file changes. |
| 08 forwarded email | The same PDF arrives again by email. It is recognised by its hash and not read twice.        |

```sh
npm test           # 100+ tests against a real Postgres, about 6 seconds
npm run eval       # scores the model answers against the values the samples were made from
npm run check      # lint, type check and tests: what CI runs
```

To read your own documents with a live model, run `ant auth login` (or set `ANTHROPIC_API_KEY`), then start it with
`RATECON_EXTRACTOR=live npm run dev`. The model is `claude-opus-5-5` unless `RATECON_MODEL` says otherwise. Set
`DATABASE_URL` to use your own Postgres instead of the throwaway one.

## How it works

```
PDF or .eml
   │
   ▼
extract     the model reads the PDF itself and must answer in a fixed schema     src/extract/
   │
   ▼
check       code compares the answer with the page and with itself               src/checks/, src/reading.ts
   │
   ▼
preview     a pure function plans every field: write, fill, keep or protect      src/plan.ts
   │        (stored with the answer; no load is touched)
   ▼
commit      the plan is worked out again with the rows locked, as a database     src/intake.ts
   │        role that cannot touch pay; if it differs from the preview, stop
   ▼
undo        takes back what the commit wrote, while it is still as written       src/intake.ts
```

## Design choices

**Preview before commit, and the commit has to prove which preview it is.** `planIntake()` is a pure function of the
document and the loads on file. It runs once for the preview and again inside the commit transaction with the rows
locked. The commit request carries the hash of the plan the person saw; if the plan is now different, the answer is
`409` and nothing is written. The rows are locked first and read second, so a commit that had to wait for another
one sees what that one wrote. When two documents race to create the same load, one wins and the other is told its
preview is out of date.

**The model is asked once.** Its answer is stored with the preview, and the commit writes that stored answer. A model
can answer the same question two ways; a person should never approve one answer and save another. The same file
arriving again is found by its SHA-256 and reuses the stored reading.

**One list says what a document may do.** `src/fields.ts` gives every field one of three rules. The preview and the
SQL are built from that list, and a test holds the database grants to it.

| Rule      | Fields                       | A document can                                              |
| --------- | ---------------------------- | ----------------------------------------------------------- |
| identity  | order number, broker, route  | set them when it creates a load; after that they only match |
| protected | carrier pay                  | set it when it creates a load; after that, nothing          |
| fillable  | dates, addresses, terms, fee | fill a blank; never replace a value                         |

**Pay is write-protected three times.** The planner never plans a write to it. The SQL that updates an existing load
can only name fillable columns, each wrapped in `COALESCE(column, $n)`. And every commit runs
`SET LOCAL ROLE ratecon_intake`, a Postgres role with `UPDATE` on the fillable columns only and no `DELETE` on loads,
so a bug in the first two layers ends in `42501 permission denied`, not in a changed rate. A test compares the
grants with the field list so they cannot drift, and another revokes the role's `INSERT` to prove commits really run
as that role.

**Which load a document is about, and when the answer is "stop".** A wrong match puts one load's details on another,
or pays a job twice, so `planIntake()` matches only when there is one answer:

| The document has                                                | What happens                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------ |
| an order number, broker and route that are on file              | it is that load, and its blanks are filled                   |
| an order number that is not on file                             | a new load                                                   |
| a number not on file that starts or ends one that is (`40652`)  | a new load, with a warning that names the other number       |
| a known order number, carrying on from an open end of its route | a new leg, with a warning that shows the pay already on file |
| a known order number on any other route                         | stop. It may be a revision, and a new load is a second pay   |
| a known order number and only part of a route                   | the one leg that agrees with that part, otherwise stop       |
| a known order number under another broker's name                | stop. Order numbers belong to one broker                     |
| a known order number and no broker name                         | matched on number and route, with a warning                  |

An order is one chain of legs. A new leg has to start where the chain ends, or end where it starts, at a place the
order has not been. A second way out of a place, a route back or a changed stop reads as a revision and is stopped.

Order numbers, broker names and places are compared on their letters and digits, in any case, and a broker's legal
ending (LLC, Inc., Co.) is left out. For order numbers the rule is one SQL function that both the stored key and
every lookup go through.

**How a wrong reading is caught.** The model is not trusted to check itself.

- _Shape:_ the API constrains the answer to the schema (`src/schema.ts`), so a missing field or a string where a
  number belongs cannot reach the code.
- _Grounding:_ the order number and every dollar amount must appear in the PDF's own text layer, read without a
  model. If they do not, the document is blocked. The order number has to stand on its own, not as a piece of a
  longer one, and an amount has to be printed as money (a dollar sign, "USD" or cents), so a ZIP code or the digits
  of a phone number cannot confirm a price. This is what catches a total the model added up itself. A VIN that is
  not on the page is a warning. A scan with no text layer gets "could not verify", never a pass.
- _Arithmetic:_ a 17-character VIN carries a check digit (49 CFR 565.15), so most mistyped characters are caught
  with no lookup. It is a warning, never a block, because a vehicle built for another market may not follow the rule.
- _Sense:_ real calendar dates, real states, a fee smaller than the pay, delivery not before pickup, an amount the
  database can hold.
- _A blank beats a guess:_ every field is nullable, and the prompt says so.

A **block** stops the commit. A **warning** has to be acknowledged by the person committing. What none of this can
catch is a real value in the wrong field, such as the customer price returned as the carrier pay. That is what the
preview and the protection on pay are for.

**How it is tested.** The tests use a real Postgres, never a stand-in for the database. Each test file gets its own
database cloned from a migrated template, so files run in parallel. The planner's write rules are also checked on
3,000 generated cases from a fixed seed. The model call is tested against a stand-in for the SDK client (request
shape, refusal, cut-off answer). The nine samples run end to end against the demo loads. The eval scores the recorded
answers against the values the PDFs were drawn from, and the result is **7 of 7 documents exact, 139 of 139
fields.** Seven documents is a regression set, not a benchmark. It shows the pipeline is wired correctly, not that a
model is always right, which is the reason the checks above exist.

**A commit can be taken back, as far as it is still the document's to take.** A commit records exactly what it
wrote, and what it wrote can be taken back while the load is still booked. Undo blanks a filled field only if it
still holds what the document wrote and no later document has filled it. It removes a vehicle only if the vehicle is still as the
document wrote it. It removes a created load only while the load is exactly what the document wrote, with no other
document committed to it and no value or vehicle added, removed or edited. Otherwise the undo is refused and the
load stays. Undo is a person's action, not a document's, and it has to delete, so it runs as the application's own
role. The database-level refusal described above covers commits.

**Smaller choices.** Money is whole cents in `integer` columns. A calendar date stays a string end to end, so a time
zone cannot move it by a day. An email attachment is a PDF if its bytes say so, whatever it is named, and anything
not read is listed, not dropped. The same new file arriving twice at once is read by the model once. Text from a
document reaches the page as text, never as markup, under a `default-src 'self'` policy. There is no sign-in, so the
server answers only requests addressed to this machine and refuses a write that another site sends through the
browser.

## What comes from production, and what is new here

This is extracted and rewritten from software I run in production for a car-hauling carrier and an auto transport
brokerage. No code, data or history was copied from those private repositories, and every document here is made up.

| Carried over from production                          | New in this repository                           |
| ----------------------------------------------------- | ------------------------------------------------ |
| Reading a load PDF with an LLM into a fixed schema    | Postgres, and the role that makes pay unwritable |
| A dry-run preview before any write                    | Grounding against the PDF's text layer           |
| An import fills blanks and never replaces a value     | The VIN check digit                              |
| Money fields are never changed by an import           | Committing the stored answer under a plan hash   |
| The same order number on another route is another leg | Undo of a commit                                 |
| A repeated import does not duplicate                  | The email front door                             |

**What production runs on.** TypeScript, Fastify 5, SQLite through better-sqlite3, React 18, zod and vitest, across
four systems with 600+ test files and 180+ migrations. SQLite is the right database there. It is one server with one
writer, and a backup is a file copy. I used Postgres here because this design leans on two things SQLite does not
have, column-level privileges and row locks.

## How this was built

I designed this system and set its rules. Nothing is written before a person sees it, a document never changes pay,
and a blank beats a guess. AI coding agents wrote the code under my direction. Every change went through the tests,
the type check, the linter and a review, including one by a second agent that had not seen the first one's
reasoning. That review earned its place here. It found a race that could add a load's vehicles twice and a matching
rule that guessed, and each fix shipped with a test that fails without it. That is also how the production systems
are built. I learned the craft by doing it.

## Limits

- No sign-in. It is a single-user demo that listens on `127.0.0.1` only. Refusing other sites' requests keeps a
  browser from being used against it; it does not make it safe to put on a network.
- A block has no override. A real system would give a person a way to resolve it on the load; this one stops.
- Offline mode knows the nine samples. Anything else needs the live model and your own credentials.
- The recorded answers are real model output (Claude Haiku 5.5, 2026-12-06), captured through Claude Code. The API
  path in `src/extract/anthropic.ts` is tested against a stand-in client and has not been run against the live API
  from this repository. `npm run record` captures the recordings again through the API.
- Names match on letters and digits, with a legal ending left out. "Keelhaven Auto" and "Keelhaven Auto Logistics"
  count as two brokers, so that document is stopped for a person, not matched on a guess. The form of company is not
  compared, so "Acme Co" and "Acme Corp" under one order number count as one broker.
- An order is treated as one chain of legs. A real second job out of the same place, or a real return leg, under
  the same order number is stopped with the revisions it looks like.
- Grounding needs a text layer. A scanned page is read, and flagged as unverified. A page that prints a price as a
  bare `1650`, with no dollar sign and no cents, or as a range such as `$1,650-2,000`, is stopped.
- A prefix printed apart from its number ("KH 40652") looks the same as a label in front of one ("No. 40652"). An
  order number read short that way passes grounding. It is caught only as a warning, once the longer number is on
  file, and only when what was read is four characters or more.
- Undo cannot tell a value someone changed and changed back from one nobody touched.

## Layout

```
src/schema.ts          what the model must answer
src/extract/           the model call, the offline recordings, the prompt
src/checks/            VIN check digit, grounding against the page
src/reading.ts         the answer turned into values, with findings
src/fields.ts          the field list and its three rules
src/plan.ts            the preview: a pure function
src/intake.ts          read, commit, discard, undo
src/store/             Postgres: migrations, loads, intakes
src/server.ts          the HTTP API (Fastify)
public/                the page (no framework, no build step)
samples/               nine made-up documents, the right answers, the recorded answers
scripts/               sample generator, eval, demo server
test/                  100+ tests
```

TypeScript runs directly on Node 24 with no build step. Dependencies: Fastify, pg, zod, the Anthropic SDK, unpdf
(PDF text), postal-mime (email).

## License

MIT. See [LICENSE](LICENSE).

Built by [LK](https://geregelabs.com).
