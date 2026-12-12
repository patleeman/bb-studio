export function appCardLine(id: string, appCards: boolean): string {
  if (appCards) return `::app{id="${id}"}`;
  return `::artifact{id="${id}"}`;
}
