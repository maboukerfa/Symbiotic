/**
 * Deriving metadata out of a ProseMirror document.
 *
 * The Yjs state is the source of truth for a note's body, and `y-prosemirror`
 * turns that state back into ProseMirror JSON without needing a DOM — which is
 * what lets the sync server record what a document is made of from a plain Node
 * process, with no editor anywhere near it.
 *
 * It walks unknown node types structurally rather than switching on `type`, so
 * a block contributed by a plugin is recorded without the core knowing it.
 *
 * Two projections come out of one walk, because the walk is the expensive part
 * and both are wanted on the same beat: the types the editor checks before it
 * mounts, and the notes this one points at.
 */

/**
 * Nodes that only hold other nodes. BlockNote wraps every block in a
 * `blockContainer` inside a `blockGroup`; neither carries text of its own, and
 * neither is a type a plugin could fail to provide.
 */
const STRUCTURAL = new Set(["doc", "blockGroup", "blockContainer"]);

export type PmAttrs = Record<string, unknown>;

export type PmNode = {
  type?: string;
  text?: string;
  content?: PmNode[];
  attrs?: PmAttrs;
  marks?: { type?: string; attrs?: PmAttrs }[];
};

/** What one walk of a document yields. */
export type DocumentFacts = {
  /** Every node and mark type the document uses. */
  types: string[];
  /** The ids of notes this document points at, deduplicated. */
  links: string[];
};

/**
 * The note a node points at, if it points at one.
 *
 * Structural, like the type collection above: *any* node or mark carrying a
 * `noteId` is a link, whatever it calls itself. Matching on `"mention"` would
 * have put a plugin's node name in the core — and this file's whole claim is
 * that it does not have one. The cost of that generality is the convention:
 * an inline type that points at a note stores the id under `noteId`, and one
 * that does so under another name is not in the graph.
 */
function noteIdOf(attrs: PmAttrs | undefined): string | null {
  const target = attrs?.noteId;
  return typeof target === "string" && target ? target : null;
}

function collect(nodes: PmNode[], types: Set<string>, links: Set<string>): void {
  for (const node of nodes) {
    if (node.type && node.type !== "text" && !STRUCTURAL.has(node.type)) {
      types.add(node.type);
    }

    const target = noteIdOf(node.attrs);
    if (target) {
      links.add(target);
    }

    for (const mark of node.marks ?? []) {
      if (mark.type) {
        types.add(mark.type);
      }
      // Marks are checked too, so a plugin implementing mentions as a mark on
      // ordinary text rather than as an atom is in the graph on the same terms.
      const marked = noteIdOf(mark.attrs);
      if (marked) {
        links.add(marked);
      }
    }

    collect(node.content ?? [], types, links);
  }
}

/**
 * Everything the rest of the app reads out of a document body.
 *
 * `types` is what the editor checks before it mounts: a document using a type
 * the loaded plugins cannot provide must not be opened, because an editor whose
 * schema is missing a node type would not merely fail to draw it — it would
 * rewrite the shared document without it. Structural wrappers are left out;
 * `doc`, `blockGroup` and `blockContainer` are BlockNote's own scaffolding,
 * present in every document and providable by no plugin, so listing them could
 * only produce a check nothing can satisfy.
 *
 * `links` is the note's outbound edges — what makes backlinks answerable
 * without opening every note to look.
 */
export function documentFacts(document: unknown): DocumentFacts {
  const root = document as PmNode | null;
  const types = new Set<string>();
  const links = new Set<string>();

  if (root && typeof root === "object") {
    collect(root.content ?? [], types, links);
  }

  return { types: [...types], links: [...links] };
}
