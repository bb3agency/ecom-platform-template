interface JsonLdProps {
  /** Stable element id so React keeps one tag per schema block. */
  id: string;
  data: Record<string, unknown>;
}

/**
 * Renders a JSON-LD structured-data block.
 *
 * `application/ld+json` is data, not executable JavaScript — no handler runs from it and
 * CSP `script-src` does not apply to it — but the serialised payload still has to be
 * escaped so a `<` inside a product name or description can never close the tag early
 * and turn merchant content into markup.
 */
export function JsonLd({ id, data }: JsonLdProps) {
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");

  return (
    <script
      id={id}
      type="application/ld+json"
      // Only safe because `json` is JSON.stringify output with every `< > &` escaped above.
      dangerouslySetInnerHTML={{ __html: json }}
    />
  );
}
