/**
 * Replace {{key}} placeholders from workflow execution data.
 */
export function interpolateTemplate(
  template: string,
  data: Record<string, unknown>,
): string {
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, key: string) => {
    const value = resolvePath(data, key);
    if (value === undefined || value === null) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  });
}

export function resolvePath(
  data: Record<string, unknown>,
  path: string,
): unknown {
  if (path === 'body' && data['body'] === undefined) {
    return JSON.stringify(data);
  }
  return path.split('.').reduce<unknown>((obj, key) => {
    if (obj && typeof obj === 'object' && key in (obj as object)) {
      return (obj as Record<string, unknown>)[key];
    }
    return data[key];
  }, data);
}
