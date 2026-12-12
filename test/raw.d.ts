// Files the tests import as text through Vite (`import doc from "../docs/api.md?raw"`).
declare module "*?raw" {
  const text: string;
  export default text;
}
