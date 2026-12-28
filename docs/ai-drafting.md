# AI drafting: what the check catches and what it misses

OpenRegulars can ask an AI model to draft a message to a guest. The owner reads
every draft and decides whether to send it. Nothing is sent by the app itself.
Nothing in Admin uses this yet; this page describes the library in the server
package.

Before a draft is shown, the app checks it in code. The check is a net for a few
things code can decide. It cannot tell whether a draft is true, kind or wise, so
every draft comes with the same sentence: "Read this before sending. The app
catches only some made-up amounts and links."

## What is refused

A draft is thrown away, and the owner is told which of these it was:

- **It is too long.**
- **A blank was left unfilled**, such as `[Name]` or `{{first_name}}`. Words
  from the owner's own note, such as "TBD", are not blanks.
- **A link, web address or email address the owner did not give.** The owner's
  note for that message is the only place a link can come from. Addresses are
  compared whole: a note with `shop.com` does not allow `boss@shop.com`.
- **A number written in digits that is in neither the guest's details nor the
  note.** Numbers are compared by value: "7pm", "7:00 PM" and "19:00" are the
  same, and so are "5만원" and "50,000원". A price or a percentage must be in the
  note as a price or a percentage. A guest's visit count or days since their
  last visit never allow a price, a percentage or a time.
- **Another reward's name**, when the restaurant's other rewards are passed in.

The restaurant's name and the guest's reward may always be written exactly. A
restaurant called "Eats.NYC" may be named; "eats.nyc/pay" is still a link.

## Known limits

The check will not be extended with more wording rules. These are the gaps:

- **Words are not read.** "A free dessert", "twenty euros", "on Friday" and
  "this week only" are never refused, in any language. Some English offer
  wording is listed next to the draft as a notice. An empty list means only that
  a short English word list matched nothing.
- **Currencies.** The list of currency signs, codes and words is short. An
  amount in a currency that is not on it reads as a plain number. Currencies
  are not told apart: "$5" in the note allows "5 euros". "2 pounds of ribs"
  reads as money.
- **Times.** A bare "7" in the note allows "7am" and "7pm". A time in words,
  such as "오후 7시", reads as the plain number 7.
- **Number spelling.** "1.500" reads as 1500, not as one and a half.
- **Long runs of digits.** Seven or more digits with spaces, dots or dashes
  between them, such as "555-0100" or "24-26 2026", pass as the one number they
  spell or when each group was given. So a phone number in the note also allows
  its groups as plain numbers: "555-0100" allows "555 guests", never "555%" or
  "$100".
- **Price ranges with a dash.** A range of seven or more digits written with
  a dash, such as "$1200-1500", reads as the one long number 12001500. A draft
  that writes it "$1200 to $1500" is then refused and written again. In a
  note, write "$1200 to $1500".
- **One unit for several numbers.** In "9 or 10% off" both numbers are
  percentages. The joining words are a short list (to, or, and, a comma, a dash,
  and the same in Spanish, French, German and Korean). Across any other word the
  first number reads as a plain number.
- **Bare web addresses.** A dotted word with no `www.`, no `/` and no `@` is
  taken as a link, except when its ending is capitalised like the start of a
  sentence ("Thanks.See"), is not in Latin letters ("пример.рф"), or follows
  parts of one or two characters ("p.ej", "ab.ly"). So "evil.De" and "ab.ly"
  pass when written bare. With a path, `https://`, `www.` or an `@` they are
  refused. A draft with a missing space, such as "soon.see you", is refused
  and written again.
- **Other rewards.** A one-word reward name such as "Coffee" is an ordinary
  word too, so it is not looked for. Another reward's name inside the guest's
  own reward ("Free Coffee" in "Free Coffee Refill") is not counted.
- **Formatting marks** such as `**bold**` are not refused.
- **The daily note** is checked for digits, links and blanks only. A number in
  words, or a name at the start of a sentence, is not caught.

## Setting it up

Settings > AI provider holds everything: the switch, the service, its address,
the model, the API key, how it writes, a monthly limit and a count of requests
by month. AI is off until an owner or admin switches it on, and it cannot be
switched on until a model is chosen and, where the service needs one, a key is
saved. People who can only look see the settings and can change or send nothing.

The server calls the AI service from this screen in three cases only:

- **The list of models.** While AI is on, asked for when an owner or admin
  opens the screen and again when the service, address or key changes. While
  AI is off, only on "Get the list of models". It sends nothing about the
  restaurant or its guests, and the API key goes with it to sign in.
- **Test connection.** One short fixed question, on a click, whether AI is on
  or off. The API key goes with it to sign in.
- **Try it.** One message for a made-up guest of a made-up restaurant, on a
  click, with AI on. No real guest is involved and nothing is sent to anyone.

Tests and samples count as requests in Usage and against the monthly limit.
Usage keeps counts only, never what was sent or written.

The API key has its own Save button; Enter in the field does the same. Nothing
else saves it: not leaving the field, not the list of models, not "Test
connection", not "Try it". While a key is typed and not saved, those three do
not run and say "Save the API key first."

An API key is saved for one service at one whole address. Changing either,
even to another path on the same server, removes the key unless a new one
arrives in the same save. A slash added at the end is not a change. A key typed
for one service or address is refused if another is saved by then, and typed
text is cleared, with the reason, as soon as the screen shows another service
or address. A saved test is forgotten when the key
or anything it tested changes.

On a server other people share, set `LIP_AI_PRIVATE_ADDRESSES=false`. The two
local choices are then switched off, and no address on a private network is
accepted.

## The switch "promise nothing beyond the facts"

The switch adds one rule to what the model is asked. It does not change the
check, which is the same with the switch on or off, and it is not a guarantee.

## Where data goes

A draft sends the guest's first name, visit count, days since their last visit
and reward, with the restaurant's name, the tone, the reason for the message and
the owner's notes. Email addresses, phone numbers, birthdays and member numbers
are never sent. The app never says a request stays on your own network: software
at a local address can pass it on, and an Ollama model with "cloud" in its name
runs on Ollama's servers.
