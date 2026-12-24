export type MenuCategory = { id: string; name: string; sort_order: number };
export type MenuSearchItem = {
  category_id: string;
  name: string;
  description?: string | null;
  sku?: string | null;
};

/** Filters the already outlet-scoped catalog without changing its server-defined ordering. */
export function filterMenuItems<T extends MenuSearchItem>(
  items: T[],
  categoryId: string | null,
  query: string,
): T[] {
  const term = query.trim().toLocaleLowerCase();
  return items.filter((item) => {
    if (categoryId && item.category_id !== categoryId) return false;
    if (!term) return true;
    return [item.name, item.description ?? '', item.sku ?? '']
      .some((value) => value.toLocaleLowerCase().includes(term));
  });
}
