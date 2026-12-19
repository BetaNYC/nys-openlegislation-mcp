# New York State Senate and Assembly rules: source archive

Report generated 2026-12-18. Data current as of 2026-12-18 (every file read that day). Last revised
2026-12-18.

The governing rules of the New York State Senate and Assembly, current and past, kept as the
documents were published, with where each came from. The current 2025-26 rules of both houses are
also converted to Markdown, so they can be compared line by line with the 2027-28 rules when those
are adopted in January 2027. Nothing here is wired into the MCP server, and the folder is not in the
npm package.

## Layout

```text
rules/
  README.md                     this index
  senate/<session>/             e.g. senate/2025-2026/
  assembly/<session>/
    <original file>             PDF or HTML exactly as published (file name kept)
    source.json                 provenance: original URL, archive URL, capture time, retrieved date,
                                sha256, size, how it was found, and the adopting and amending
                                resolutions
    resolutions/<year>-<no>.*   Open Legislation record (.json, full text inside) and official PDF
                                of the adopting and amending resolutions, 2009 on
    openleg-law/<law>-<date>.json  Open Legislation law tree (CMS = Senate Rules, CMA = Assembly
                                Rules) as published on that date, 2014 on
    rules.md                    text conversion (2025-2026 only)
```

Session folders are named for the two-year legislative session (`2025-2026`). A session can hold
more than one version when the rules were amended mid-session; `source.json` says which is which.

## Sources

- **Internet Archive** (web.archive.org): every PDF and HTML file published by the Senate or
  Assembly. Raw captures were fetched with `id_` URLs, found through the CDX API. nysenate.gov
  itself was never read: it blocks scripts.
- **NYS Open Legislation API** (legislation.nysenate.gov): resolution records and PDFs, and the
  versioned law trees for the Senate Rules (`CMS`) and Assembly Rules (`CMA`). Stored JSON is the
  API's response as served; no API key is stored.
- **nyassembly.gov**, two requests: the live Rules index page (saved) and the live `rules_2026.pdf`
  (used only to confirm the archived copy is byte-identical).

Before 2009 there is nothing in Open Legislation, so older sessions depend on what the Internet
Archive captured. Old Senate rules were HTML pages on senate.state.ny.us. Old Assembly rules were
PDFs and HTML pages on assembly.state.ny.us.

## Index

Resolutions: Open Legislation print numbers where the API has them (R = Senate resolution, E =
Assembly resolution, J = Senate legislative resolution), otherwise as named in the document itself.

| Chamber | Session | Published files | Source | Adopted by | Also stored | Notes and gaps |
|---|---|---|---|---|---|---|
| Assembly | [2001-2002](assembly/2001-2002/source.json) | [`rule-01.html`](assembly/2001-2002/rule-01.html)<br>[`rules-index.html`](assembly/2001-2002/rules-index.html) | Internet Archive, 2002-11-27; Internet Archive, 2002-11-28 | Assembly Resolution 4 of 2001, amended by Assembly Resolutions 51 and 1014 of 2001 and 1953 of 2002 | — |  |
| Assembly | [2003-2004](assembly/2003-2004/source.json) | [`rules-index.html`](assembly/2003-2004/rules-index.html) | Internet Archive, 2004-10-09 | Assembly Resolution 4 of 2003 | — |  |
| Assembly | [2005-2006](assembly/2005-2006/source.json) | — | — | — | — | Gap: no capture found. |
| Assembly | [2007-2008](assembly/2007-2008/source.json) | [`2007rules.pdf`](assembly/2007-2008/2007rules.pdf) | Internet Archive, 2010-12-23 | Assembly Resolution 7 of 2007, amended by Assembly Resolution 503 of 2007 | — |  |
| Assembly | [2009-2010](assembly/2009-2010/source.json) | [`joint-rules.html`](assembly/2009-2010/joint-rules.html)<br>[`rule-01.html`](assembly/2009-2010/rule-01.html)<br>[`rule-02.html`](assembly/2009-2010/rule-02.html)<br>[`rule-03.html`](assembly/2009-2010/rule-03.html)<br>[`rule-04.html`](assembly/2009-2010/rule-04.html)<br>[`rule-05.html`](assembly/2009-2010/rule-05.html)<br>[`rule-06.html`](assembly/2009-2010/rule-06.html)<br>[`rule-07.html`](assembly/2009-2010/rule-07.html)<br>[`rule-08.html`](assembly/2009-2010/rule-08.html)<br>[`rule-09.html`](assembly/2009-2010/rule-09.html)<br>[`rule-10.html`](assembly/2009-2010/rule-10.html)<br>[`rules-index.html`](assembly/2009-2010/rules-index.html) | Internet Archive, 2010-11-21; Internet Archive, 2010-12-23 | E6 of 2009 | 1 resolution file(s) | The site linked 2007rules.pdf during this session; the 2009-10 text is in the HTML rule pages (all captured 2010-12-23). |
| Assembly | [2011-2012](assembly/2011-2012/source.json) | [`2011Rules.pdf`](assembly/2011-2012/2011Rules.pdf) | Internet Archive, 2011-06-11 | E6 of 2011 | 1 resolution file(s) |  |
| Assembly | [2013-2014](assembly/2013-2014/source.json) | [`2013rules.pdf`](assembly/2013-2014/2013rules.pdf) | Internet Archive, 2013-04-06 | E6 of 2013 | 1 resolution file(s), 1 law snapshot(s) |  |
| Assembly | [2015-2016](assembly/2015-2016/source.json) | [`2015rules.pdf`](assembly/2015-2016/2015rules.pdf)<br>[`2016rules.pdf`](assembly/2015-2016/2016rules.pdf)<br>[`rules_20161231.pdf`](assembly/2015-2016/rules_20161231.pdf) | Internet Archive, 2015-09-21; Internet Archive, 2016-06-22; Internet Archive, 2016-12-20 | E6 of 2015; amended E1086 (2016-03-21) | 3 resolution file(s), 2 law snapshot(s) |  |
| Assembly | [2017-2018](assembly/2017-2018/source.json) | [`rules_2017.pdf`](assembly/2017-2018/rules_2017.pdf)<br>[`rules_2018.pdf`](assembly/2017-2018/rules_2018.pdf) | Internet Archive, 2017-04-21; Internet Archive, 2018-12-19 | E6 of 2017; amended E741 (2018-01-16) | 3 resolution file(s), 3 law snapshot(s) |  |
| Assembly | [2019-2020](assembly/2019-2020/source.json) | [`rules_2020.pdf`](assembly/2019-2020/rules_2020.pdf) | Internet Archive, 2020-09-25 | E6 of 2019; amended E644 (2020-01-13) | 3 resolution file(s), 2 law snapshot(s) | Gap: the as-adopted 2019 PDF was not found; the CMA 2019-01-11 law snapshot has that text. |
| Assembly | [2021-2022](assembly/2021-2022/source.json) | [`rules_2021.pdf`](assembly/2021-2022/rules_2021.pdf)<br>[`rules_2022.pdf`](assembly/2021-2022/rules_2022.pdf) | Internet Archive, 2021-01-23; Internet Archive, 2022-01-30 | E6 of 2021 | 1 resolution file(s), 2 law snapshot(s) |  |
| Assembly | [2023-2024](assembly/2023-2024/source.json) | [`rules_2023.pdf`](assembly/2023-2024/rules_2023.pdf) | Internet Archive, 2023-01-27 | E6 of 2023; amended E87 (2023-02-06) | 3 resolution file(s), 2 law snapshot(s) | Gap: the version amended by E87 of 2023 (and any 2024 reprint) was not found. The CMA 2023-02-10 law snapshot has the amended text. |
| Assembly | [2025-2026](assembly/2025-2026/source.json) | [`rules-index-2026-12-18.html`](assembly/2025-2026/rules-index-2026-12-18.html)<br>[`rules_2025.pdf`](assembly/2025-2026/rules_2025.pdf)<br>[`rules_2026.pdf`](assembly/2025-2026/rules_2026.pdf) | Internet Archive, 2025-01-19; Internet Archive, 2026-05-17; nyassembly.gov, read live | E6 of 2025; amended E826 (2026-01-12) | 3 resolution file(s), 2 law snapshot(s), **[rules.md](assembly/2025-2026/rules.md)** | Current. rules.md is a text conversion of rules_2026.pdf (E6 of 2025 as amended by E826 of 2026). |
| Senate | [1995-1996](senate/1995-1996/source.json) | [`rules.html`](senate/1995-1996/rules.html) | Internet Archive, 1996-11-20 | Senate Resolution 6 (1995), amended by Senate Resolutions 328 of 1995 and 2205 of 1996 | — |  |
| Senate | [1997-1998](senate/1997-1998/source.json) | [`rules.html`](senate/1997-1998/rules.html) | Internet Archive, 1997-12-10 | Senate Resolution 9, amended by Senate Resolution 81 of 1997 | — |  |
| Senate | [1999-2000](senate/1999-2000/source.json) | [`rules.html`](senate/1999-2000/rules.html) | Internet Archive, 2000-08-17 | Senate Resolution 9 of 1999 | — |  |
| Senate | [2001-2002](senate/2001-2002/source.json) | [`rules.html`](senate/2001-2002/rules.html) | Internet Archive, 2001-09-14 | Senate Resolution 9, amended by Senate Resolution 316 of 2001 | — |  |
| Senate | [2003-2004](senate/2003-2004/source.json) | — | — | — | — | Gap: no capture of the 2003-04 Senate rules found (senate.state.ny.us captures jump from 2001 to 2005). Not in the Open Legislation API (starts 2009). |
| Senate | [2005-2006](senate/2005-2006/source.json) | [`rules.html`](senate/2005-2006/rules.html) | Internet Archive, 2005-09-23 | Senate Resolution 10 of 2005, amended by Senate Resolution 195 of 2005 | — |  |
| Senate | [2007-2008](senate/2007-2008/source.json) | [`rules.html`](senate/2007-2008/rules.html) | Internet Archive, 2008-03-19 | Senate Resolution 9 of 2007, amended by Senate Resolution 139 of 2007 | — |  |
| Senate | [2009-2010](senate/2009-2010/source.json) | — | — | R9 of 2009; amended R2790 (2009-07-09), R2844 (2009-07-15) | 5 resolution file(s) | No PDF or HTML capture found. R9 (adopted 2009-01-12) and R2844 (adopted 2009-07-15, after the 2009 leadership fight) carry the text. R67/R68 failed. |
| Senate | [2011-2012](senate/2011-2012/source.json) | — | — | R7 of 2011, R260 of 2011, R338 of 2011 | 5 resolution file(s) | R7 adopted rules for "a certain period of time"; R338 (2011-01-31) established the 2011-12 rules. No published PDF capture found. |
| Senate | [2013-2014](senate/2013-2014/source.json) | — | — | R1 of 2013 | 2 resolution file(s), 1 law snapshot(s) | No published PDF capture found; R1 and the 2014-09-22 law snapshot carry the text. |
| Senate | [2015-2016](senate/2015-2016/source.json) | — | — | R5 of 2015 | 2 resolution file(s), 1 law snapshot(s) | No published PDF capture found. |
| Senate | [2017-2018](senate/2017-2018/source.json) | — | — | R4 of 2017 | 2 resolution file(s), 2 law snapshot(s) | No published PDF capture found. |
| Senate | [2019-2020](senate/2019-2020/source.json) | — | — | R3 of 2019 | 2 resolution file(s), 1 law snapshot(s) | No published PDF capture found. |
| Senate | [2021-2022](senate/2021-2022/source.json) | — | — | R2 of 2021 | 2 resolution file(s), 1 law snapshot(s) | No published PDF capture found. |
| Senate | [2023-2024](senate/2023-2024/source.json) | [`2023-24_rules_of_the_senate_-_march_2023_update.pdf`](senate/2023-2024/2023-24_rules_of_the_senate_-_march_2023_update.pdf) | Internet Archive, 2024-03-14 | R2 of 2023; amended J444 (2023-02-14) | 4 resolution file(s), 2 law snapshot(s) |  |
| Senate | [2025-2026](senate/2025-2026/source.json) | [`rules-of-the-senate-2025-26.pdf`](senate/2025-2026/rules-of-the-senate-2025-26.pdf) | Internet Archive, 2025-03-07 | R2 of 2025 | 2 resolution file(s), 1 law snapshot(s), **[rules.md](senate/2025-2026/rules.md)** | Current. rules.md is a text conversion of rules-of-the-senate-2025-26.pdf. |

## Gaps

- **Senate 2003-04:** no capture found, and the session is before Open Legislation.
- **Senate 2009-10 through 2021-22:** no capture of the PDF the Senate published. The adopting
  resolutions (full text, from Open Legislation) and, from 2014, the law snapshots stand in.
- **Assembly 2005-06:** no capture found.
- **Assembly 2001-02 and 2003-04:** only the index page (with the adopting resolution) was
  captured, plus Rule I for 2001-02. Captures of the rule pages for those years are really 2007
  pages, so they are not stored.
- **Assembly 2019 as adopted, 2023 as amended by E87, and any 2024 reprint:** not found as PDFs.
  The `CMA` law snapshots of 2019-01-11 and 2023-02-10 carry that text.
- **Assembly resolutions E9 of 2021 and E493 of 2022** are named in the 2021-22 PDFs but were not
  found by the API title search, so they are not stored.
- **Joint Rules** are printed in both books. The `CMA` law tree has them; `CMS` does not.

## How the Markdown was made and checked

`pdftotext -layout`, then a short script that removes page furniture, joins wrapped lines and
adds headings. Each file was checked word by word against the Open Legislation law text for the
same rules (`CMS` 2025-01-17 and `CMA` 2026-01-16): the words and their order match, apart from
places where the two official copies differ from each other. The notes at the top of each
`rules.md` list what was left out and changed in layout.

Total: 138 files, 34 MB (2026-12-18).

These are public records of the State of New York. The archive was assembled by BetaNYC.
