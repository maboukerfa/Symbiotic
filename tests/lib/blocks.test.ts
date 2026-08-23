import { describe, expect, it } from "vitest";

import { documentFacts, type PmNode } from "@/lib/blocks";

/**
 * The server's half of the document walk — the one that runs with no editor
 * anywhere near it, over ProseMirror JSON decoded from the Yjs state.
 *
 * It walks structurally rather than switching on `type`, which is what lets a
 * block a plugin contributed be recorded without the core knowing it exists.
 * These tests hold that generality in place: the moment someone matches on
 * `"mention"` by name, a plugin's own node name is in the core.
 */

/** BlockNote's scaffolding: every block sits in a container inside a group. */
function doc(...blocks: PmNode[]): PmNode {
  return {
    type: "doc",
    content: [
      {
        type: "blockGroup",
        content: blocks.map((block) => ({ type: "blockContainer", content: [block] })),
      },
    ],
  };
}

const paragraph = (...content: PmNode[]): PmNode => ({ type: "paragraph", content });
const text = (value: string): PmNode => ({ type: "text", text: value });

describe("documentFacts types", () => {
  it("collects the node types a document uses", () => {
    const facts = documentFacts(doc(paragraph(text("hi")), { type: "codeBlock" }));

    expect(facts.types).toContain("paragraph");
    expect(facts.types).toContain("codeBlock");
  });

  it("leaves out BlockNote's structural scaffolding", () => {
    // `doc`, `blockGroup` and `blockContainer` are in every document and
    // providable by no plugin, so listing them could only produce a check
    // nothing can satisfy — and the editor refuses to mount on a failed check.
    const facts = documentFacts(doc(paragraph(text("hi"))));

    expect(facts.types).not.toContain("doc");
    expect(facts.types).not.toContain("blockGroup");
    expect(facts.types).not.toContain("blockContainer");
  });

  it("leaves out text nodes", () => {
    expect(documentFacts(doc(paragraph(text("hi")))).types).not.toContain("text");
  });

  it("collects mark types", () => {
    const facts = documentFacts(
      doc(paragraph({ type: "text", text: "hi", marks: [{ type: "bold" }, { type: "link" }] })),
    );

    expect(facts.types).toContain("bold");
    expect(facts.types).toContain("link");
  });

  it("records a plugin's own node type without knowing what it is", () => {
    const facts = documentFacts(doc({ type: "somethingAPluginInvented" }));
    expect(facts.types).toContain("somethingAPluginInvented");
  });

  it("deduplicates", () => {
    const facts = documentFacts(doc(paragraph(text("a")), paragraph(text("b"))));
    expect(facts.types.filter((type) => type === "paragraph")).toHaveLength(1);
  });

  it("descends into nested content, including a table's cells", () => {
    // On this side a table's cells are ordinary nodes with ordinary `content`,
    // which is why link extraction never had the bug the client-side walk did.
    const facts = documentFacts(
      doc({
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [{ type: "tableCell", content: [paragraph(text("in a cell"))] }],
          },
        ],
      }),
    );

    expect(facts.types).toEqual(
      expect.arrayContaining(["table", "tableRow", "tableCell", "paragraph"]),
    );
  });
});

describe("documentFacts links", () => {
  it("reads a noteId off any node, whatever the node calls itself", () => {
    const facts = documentFacts(
      doc(paragraph({ type: "aPluginsOwnMentionNode", attrs: { noteId: "n1" } })),
    );

    expect(facts.links).toEqual(["n1"]);
  });

  it("reads a noteId off a mark too", () => {
    // A plugin implementing mentions as a mark on ordinary text rather than as
    // an atom is in the graph on the same terms.
    const facts = documentFacts(
      doc(paragraph({ type: "text", text: "see", marks: [{ type: "noteLink", attrs: { noteId: "n2" } }] })),
    );

    expect(facts.links).toEqual(["n2"]);
  });

  it("deduplicates edges to the same note", () => {
    const facts = documentFacts(
      doc(
        paragraph({ type: "mention", attrs: { noteId: "n1" } }),
        paragraph({ type: "mention", attrs: { noteId: "n1" } }),
      ),
    );

    expect(facts.links).toEqual(["n1"]);
  });

  it("finds links nested inside a table cell", () => {
    const facts = documentFacts(
      doc({
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [paragraph({ type: "mention", attrs: { noteId: "buried" } })],
              },
            ],
          },
        ],
      }),
    );

    expect(facts.links).toEqual(["buried"]);
  });

  it("ignores a noteId that is not a non-empty string", () => {
    const facts = documentFacts(
      doc(
        paragraph({ type: "mention", attrs: { noteId: "" } }),
        paragraph({ type: "mention", attrs: { noteId: 42 } }),
        paragraph({ type: "mention", attrs: { noteId: null } }),
      ),
    );

    expect(facts.links).toEqual([]);
  });

  it("does not treat another attribute name as a link", () => {
    // The cost of walking structurally is this convention: an inline type that
    // points at a note stores the id under `noteId`, and one that does not is
    // simply not in the graph.
    const facts = documentFacts(doc(paragraph({ type: "mention", attrs: { note: "n1" } })));
    expect(facts.links).toEqual([]);
  });
});

describe("documentFacts on unusable input", () => {
  it("returns empty facts rather than throwing", () => {
    for (const input of [null, undefined, "a string", 42, {}, { content: [] }]) {
      expect(documentFacts(input)).toEqual({ types: [], links: [] });
    }
  });

  it("tolerates nodes with no type and no content", () => {
    expect(documentFacts({ content: [{}, { attrs: {} }, { marks: [{}] }] })).toEqual({
      types: [],
      links: [],
    });
  });
});
