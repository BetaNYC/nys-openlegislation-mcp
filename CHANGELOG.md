# Changelog

All notable changes to `@betanyc/nys-openlegislation-mcp` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed in the answers

- **Every bill answer links the bill itself.** The last lines of an answer named the source with the link of the
  Open Legislation home page, and an assistant gave that link as the bill's (reported for S7694). Answers about one
  bill, law section or Assembly committee now say `Link to this record:` with that record's own page, above the
  source line, and a list says to use each result's own `url`. `get_bill_votes` gains `url`. Bills answered from
  the local copy had no `url` at all in `get_bill`, `search_bills` and `list_bills`; they have it now.
- **The JSON of a data answer is now alone in its first text block** (#140), so a program can parse it as it is. The
  source lines, which followed it after a `---` line, are the second block, also when the answer is cut to fit the
  size limit. The three shared tools (`whats_changed`, `about_betanyc`, `about_data`) keep their own format. An
  error is plain sentences marked `isError`, not JSON. A notice from BetaNYC, when there is one, is a last block on
  any of them. **If you built on this server: read every text block, not only the first.** The source, the date
  and the paging line are no longer in the first one.
- **Each answer names only what BetaNYC did to that answer** (#52). The source line listed every change BetaNYC may
  make to any answer, so a law section spoke of vote lists. It now says only what applies, such as "links to
  nysenate.gov". `about_data` keeps the full list, and an answer cut to fit says so in its last lines too.
- **The `\n` markers in law text are said to be the Senate's own** (#51): in `get_law_section`'s description, and in
  `betanyc.note` when the text shown has any. The text itself is unchanged.

### Added

- **The count on a Senate floor moment is the one read aloud for that bill** (`result` in `moments`, `find_bill_video`).
  A bill could get the count of the next bill, when the chair read that one or the clerk corrected a reading, or a
  nomination's later that day: S8272 was read out as 60 to 0 on May 13, 2026, and was given as 54 to 6. The clerk's
  corrections now count too: when "Ayes, 61" is followed by "Excuse me. Ayes, 60. Nays, 1", the last count is
  given. In 134 floor transcripts from 2025 and 2026, 43 of 3,853 readings had another bill's count or one the clerk
  corrected, and 13 readings were missing. **The official roll call can still differ** from what was read aloud, and
  the answer now says so: `get_bill_votes` has the official one.
- **Finder fixes from the last review round that never reached this version.**
  - `find_bill_video`: when the Senate's list of a year's transcripts is asked (the local copy lacks one of the bill's
    days), a second sitting on a day the copy has is now added too. When the copy has every day, the list is not asked,
    as before. A sitting whose transcript reads the bill no longer says it is "not known to name the bill".
  - Floor moments: "Senate Print 1-A of 2025" and "Senate Print 1, which we passed in June 2025" are the 2025 bill, not
    this session's; a number read with no house named never takes the house of the next bill's sponsor.
  - `search_remarks`: with `until`, a page of later matches no longer hides an earlier one; a transcript that comes back
    with no text is named as not read; matches left unread after three pages are said.
  - A search that answers one page and then fails names both of its sources, marked partial.
  - A transcript link of an unknown kind on an Assembly bill page is set aside for a person to see, not dropped.
