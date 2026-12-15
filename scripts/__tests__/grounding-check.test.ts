import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { findEndorsedListItems, findUngroundedClaims, groundingAssertion, parseProviderOutput } from "../grounding-check.mjs";

// Deliberately NOT vehicle-specific: the checker must work for any system (water heater here).
function trace(results: Array<Record<string, unknown>>): string {
  const payload = {
    retrieval_metadata: { retrieval_contract: { evidence_rule: "standards like ABYC, NEC, ISO" } },
    results,
    count: results.length,
  };
  return `MCP Tool Result (search_van_manuals): ${JSON.stringify([{ type: "text", text: JSON.stringify(payload) }])}`;
}

const CHUNK = {
  page: 42,
  section: "3.2 Water Heater Mounting",
  text: "3.2 Water Heater Mounting Secure the bracket with M6 screws to 8.85 ft lb (12 Nm). Part 14K024 supplies 120V. Maximum pressure 45 psi.",
};

describe("grounding-check", () => {
  it("accepts an answer whose specs, sections, pages and parts are all in the evidence", () => {
    const output = `${trace([CHUNK])}\n\nTorque the bracket to **8.85 ft·lb (12 Nm)** (Section 3.2, p. 42). Part 14K024 is rated for 120V and 45 psi.`;
    const res = groundingAssertion(output, { vars: { question: "how do I mount the heater?" } });
    expect(res.reason).toContain("All specs");
    expect(res.pass).toBe(true);
  });

  it("flags invented specs, section/page citations, part numbers and standards", () => {
    const output = `${trace([CHUNK])}\n\nPer Section 4.5.2 (p. 99), loads over 40A need a 10 AWG cable, part 77Z999, and ABYC E-11 requires 25 ft-lb.`;
    const { answer, evidence, pages } = parseProviderOutput(output);
    const kinds = findUngroundedClaims({ answer, evidence, pages }).map((c) => `${c.type}:${c.claim}`);
    expect(kinds).toEqual(
      expect.arrayContaining(["section:Section 4.5.2", "page:page 99", "spec:40A", "spec:10 AWG", "part:77Z999", "standard:ABYC", "spec:25 ft-lb"])
    );
  });

  it("does not count the retrieval contract's instructions as evidence", () => {
    const output = `${trace([CHUNK])}\n\nFollow ABYC guidance.`;
    const res = groundingAssertion(output, {});
    expect(res.pass).toBe(false);
    expect(res.reason).toContain("standard: ABYC");
  });

  it("accepts values restated from the user's question and tool-computed values", () => {
    const calc = `MCP Tool Result (calculate_dc_wire_and_fuse): ${JSON.stringify([{ type: "text", text: JSON.stringify({ recommended_awg: "2 AWG", fuse_amps: 200 }) }])}`;
    const output = `${trace([CHUNK])}\n${calc}\n\nFor your 2000W load use 2 AWG.`;
    const res = groundingAssertion(output, { vars: { question: "size cable for a 2000W load" } });
    expect(res.pass).toBe(true);
  });

  it("ignores ambiguous single letters in prose and table cells", () => {
    const output = `${trace([CHUNK])}\n\n| 62 A Pillar | W | 3 L |\nUse the 3.2 mounting steps.`;
    expect(groundingAssertion(output, {}).pass).toBe(true);
  });

  it("matches part numbers despite stray spaces around hyphens from PDF extraction", () => {
    const chunk = { page: 7, text: "order jumper cable AB1C- 14301-K* for twin systems" };
    const output = `${trace([chunk])}\n\nUse jumper cable AB1C-14301-K.`;
    expect(groundingAssertion(output, {}).pass).toBe(true);
  });

  it("skips when there is no tool evidence", () => {
    expect(groundingAssertion("just an answer with 40A", {}).pass).toBe(true);
  });

  describe("own advice must not endorse documented list items", () => {
    // Neutral synthetic table: a drain-valve list where each row is documented for a different purpose.
    const TABLE = {
      page: 7,
      section: "5.1 Valve Positions",
      text: "| Item # | Purpose |\n| 11 | Waste drain |\n| 12 | Potable fill |\n| 13 | Waste drain |",
    };
    const answerWith = (guidance: string) =>
      `${trace([TABLE])}\n\nThe manual lists valves (Section 5.1, p. 7).\n\n## General Guidance (not from the indexed manuals)\n\n${guidance}\n\n---\n\nAnswer basis: indexed manual.`;

    it("flags specific documented item numbers named in the general-guidance section", () => {
      const output = answerWith("- For a new line, use the documented valves (items 11/13) rather than a body panel.");
      const { answer, evidence } = parseProviderOutput(output);
      expect(findEndorsedListItems({ answer, evidence }).map((c) => c.value).sort()).toEqual(["11", "13"]);
      const res = groundingAssertion(output, { vars: { question: "which valve?" } });
      expect(res.pass).toBe(false);
      expect(res.reason).toContain("endorsed-item");
    });

    it("allows generic own advice and item numbers cited inside the manual-attributed part", () => {
      const output = answerWith("- Create a dedicated, clean, bare-metal location and keep runs short.").replace(
        "The manual lists valves",
        "The manual lists valves (items 11, 12 and 13)"
      );
      const { answer, evidence } = parseProviderOutput(output);
      expect(findEndorsedListItems({ answer, evidence })).toEqual([]);
      expect(groundingAssertion(output, { vars: { question: "which valve?" } }).pass).toBe(true);
    });

    // False-positive corpus: legitimate own advice that mentions a number which also happens to be a token in the
    // evidence (row id 11/12/13, page 7, section 5.1). `flagged` documents what the heuristic does today; cases
    // marked KNOWN_FP are real limitations, kept visible so a future tightening shows up as a test change.
    const guidanceFlags = (guidance: string) => {
      const { answer, evidence } = parseProviderOutput(answerWith(guidance));
      return findEndorsedListItems({ answer, evidence }).map((c) => c.value).sort();
    };
    const corpus: Array<{ name: string; guidance: string; flagged: string[]; knownFp?: boolean }> = [
      { name: "bare quantity/spec with no identifier noun", guidance: "- Tighten to 12 Nm and use a 13 mm wrench.", flagged: [] },
      { name: "years, voltages and amps", guidance: "- Systems from 2012 onward typically run 12 V with a 13 A load.", flagged: [] },
      { name: "page/section references", guidance: "- See page 7 and section 5.1 for details.", flagged: [] },
      { name: "own numbered steps", guidance: "1. Isolate power.\n2. Drain the line.\n3. Refill.", flagged: [] },
      { name: "directing to documented items generically", guidance: "- Use the documented valves rather than improvising.", flagged: [] },
      { name: "noun + number for user's own hardware (coincides with a row id)", guidance: "- Add a fuse 12 inline near the battery.", flagged: ["12"], knownFp: true },
      { name: "'position 11' meaning mounting spot, not a table row", guidance: "- Mount the pump in position 11 of your own layout.", flagged: ["11"], knownFp: true },
      // Observed in a real local run: own-advice bullet pointed at the exact items the manual documents for that
      // very purpose ("use the dedicated grounds, pins 1 and 4"). Purpose-matching cannot be decided
      // deterministically from numbers alone, so this is flagged although the advice is correct.
      { name: "items documented for the SAME purpose, restated in guidance", guidance: "- Use the dedicated returns the manual lists for this circuit (items 11 and 13).", flagged: ["11", "13"], knownFp: true },
      // Mechanically suppressed classes (neutral wording): warnings against an item, and list-gap / lookup notes.
      { name: "warning against a documented item", guidance: "- Do not use item 11; it is documented for waste drainage.", flagged: [] },
      { name: "avoid / never wording", guidance: "- Avoid items 11 and 13 for potable water. Never reuse them.", flagged: [] },
      { name: "list-gap note", guidance: "- The table has gaps (items 14-15 are not shown in the retrieved text); verify in the source.", flagged: [] },
      { name: "lookup note", guidance: "- To find where item 12 sits, reference the full diagram in the manual.", flagged: [] },
      { name: "endorsement + verify is still flagged", guidance: "- Use item 12 for the new line, but verify it in the diagram.", flagged: ["12"] },
      { name: "recommendation next to a gap note is still flagged", guidance: "- The best choice is item 12; some rows are missing from the list.", flagged: ["12"] },
      { name: "true positive: picks documented rows", guidance: "- Choose items 11 and 13.", flagged: ["11", "13"] },
    ];
    for (const c of corpus) {
      it(`corpus${c.knownFp ? " [KNOWN_FP]" : ""}: ${c.name}`, () => {
        expect(guidanceFlags(c.guidance)).toEqual(c.flagged);
      });
    }

    it("ignores numbers in own advice that are not documented list items", () => {
      const output = answerWith("- Use item 99 from your own parts bin.");
      const { answer, evidence } = parseProviderOutput(output);
      expect(findEndorsedListItems({ answer, evidence })).toEqual([]);
    });
  });
  describe("real-run false positives (trimmed fixtures, labeled regressions)", () => {
    // Verbatim "General guidance" text from real local runs plus the evidence snippets around the named numbers.
    // Concrete cases live only here; the neutral corpus above covers the class.
    const fixtures = JSON.parse(
      readFileSync(new URL("./fixtures/endorsed-item-false-positives.json", import.meta.url), "utf8")
    ) as Array<{ id: string; evidenceSnippets: string[]; guidance: string }>;
    for (const f of fixtures) {
      it(`${f.id}: warnings and gap notes are not endorsements`, () => {
        const answer = `## General Guidance (not from the indexed manuals)\n\n${f.guidance}`;
        expect(findEndorsedListItems({ answer, evidence: f.evidenceSnippets.join("\n") })).toEqual([]);
      });
    }
  });
});
