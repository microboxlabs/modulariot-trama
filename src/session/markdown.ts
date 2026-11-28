import MarkdownIt from "markdown-it";

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
// An answer must not make the app fetch anything.
md.disable("image");
md.validateLink = (url: string) => /^(https?:|mailto:)/i.test(url.trim());

/** HTML for an agent's final answer: raw HTML escaped, only http(s) and mailto links, no images. */
export function renderAnswer(text: string): string {
  return md.render(text);
}
