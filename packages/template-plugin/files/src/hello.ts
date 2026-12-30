/**
 * The sample's logic, kept apart from the command so it is a plain function that is easy to test.
 * Replace it with what the plugin really does.
 */
export function greeting(who: string | undefined): string {
  const name = who?.trim();
  return `hello ${name ? name : 'world'}, from the {{name}} plugin`;
}
