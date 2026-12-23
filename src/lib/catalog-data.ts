import "server-only";
import { getAdminClient } from "@/lib/supabase/admin";
import { slugify } from "./catalog";
import { SEED_DATA } from "./admin/mock-data";

// Public catalog read path. Runs server-side via the service-role client (the
// public/marketing pages are unauthenticated, and products/categories have no
// anon SELECT policy — the tables stay closed to the browser key). The column
// projections below are EXPLICIT and deliberately omit list_price_cents: no
// price ever leaves the database on this path. Olleik shows negotiated pricing
// only after sign-in.

// list_price_cents is intentionally NOT in this list. parent_id (0006) is pure
// taxonomy — still no price/cost data on this path.
const PRODUCT_COLUMNS =
  "id, name, description, category_id, unit, unit_size, image_url, is_active";
const CATEGORY_COLUMNS = "id, name, description, parent_id";

export type PublicProduct = {
  id: string;
  name: string;
  description: string | null;
  unit: string;
  unitSize: string;
  imageUrl: string | null;
};

export type PublicSubcategory = {
  id: string;
  name: string;
  products: PublicProduct[];
};

export type PublicCategory = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  parentId: string | null;
  // For a PARENT: own products + all children's products (so tiles/counts and
  // the empty check cover the whole tree). For a child: just its own.
  products: PublicProduct[];
  // Present on parents that have subcategories: own products first (as
  // ownProducts) then each child, for the subheading layout on the detail page.
  ownProducts: PublicProduct[];
  children: PublicSubcategory[];
};

// What a category tile (home page, /catalog) needs.
export type CategoryTile = Pick<PublicCategory, "id" | "slug" | "name" | "description">;

type CatRow = { id: string; name: string; description: string | null; parent_id: string | null };
type ProdRow = {
  id: string;
  name: string;
  description: string | null;
  category_id: string | null;
  unit: string;
  unit_size: string;
  image_url: string | null;
};

function group(cats: CatRow[], prods: ProdRow[]): PublicCategory[] {
  const byCat = new Map<string, PublicProduct[]>();
  for (const p of prods) {
    if (!p.category_id) continue; // uncategorized → hidden from the public catalog
    const item: PublicProduct = {
      id: p.id,
      name: p.name,
      description: p.description,
      unit: p.unit,
      unitSize: p.unit_size,
      imageUrl: p.image_url,
    };
    const arr = byCat.get(p.category_id);
    if (arr) arr.push(item);
    else byCat.set(p.category_id, [item]);
  }
  return cats.map((c) => {
    const own = byCat.get(c.id) ?? [];
    const children: PublicSubcategory[] = cats
      .filter((child) => child.parent_id === c.id)
      .map((child) => ({ id: child.id, name: child.name, products: byCat.get(child.id) ?? [] }));
    return {
      id: c.id,
      slug: slugify(c.name),
      name: c.name,
      description: c.description,
      parentId: c.parent_id,
      products: [...own, ...children.flatMap((ch) => ch.products)],
      ownProducts: own,
      children,
    };
  });
}

// Fallback used only when Supabase isn't configured (local/preview without env).
// Mirrors the admin readers; built from the same seed, and price-free because
// list_price_cents simply isn't read.
function buildFromSeed(): PublicCategory[] {
  const cats: CatRow[] = SEED_DATA.categories.map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description ?? null,
    parent_id: c.parentId ?? null,
  }));
  const prods: ProdRow[] = SEED_DATA.products
    .filter((p) => p.isActive)
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description ?? null,
      category_id: p.categoryId,
      unit: p.unit,
      unit_size: p.unitSize,
      image_url: p.imageUrl ?? null,
    }));
  return group(cats, prods);
}

/** TOP-LEVEL categories with at least one active product (own or in a child) —
 *  for the index/homepage tiles. Subcategories don't get their own tiles; their
 *  products roll up into the parent (D4). Asks for one product id per category,
 *  never the whole product table. */
export async function fetchCategoryTiles(): Promise<CategoryTile[]> {
  const admin = getAdminClient();
  if (!admin) return buildFromSeed().filter((c) => !c.parentId && c.products.length > 0);

  const { data, error } = await admin
    .from("categories")
    .select(`${CATEGORY_COLUMNS}, products(id)`)
    .eq("products.is_active", true)
    .limit(1, { referencedTable: "products" })
    .order("name", { ascending: true });
  if (error) {
    console.error("[catalog] failed to load category tiles:", error.message);
    return [];
  }

  const cats = data as unknown as (CatRow & { products: { id: string }[] })[];
  const stocked = new Set(cats.filter((c) => c.products.length > 0).flatMap((c) => [c.id, c.parent_id]));
  return cats
    .filter((c) => !c.parent_id && stocked.has(c.id))
    .map((c) => ({ id: c.id, slug: slugify(c.name), name: c.name, description: c.description }));
}

/** One category by slug with its own and its children's products, including
 *  real-but-empty ones (for the detail page). Undefined = unknown slug.
 *  shortcut: one category lists at most the API's row cap (1,000 by default);
 *  page the list if a single category ever gets that big. */
export async function fetchPublicCategory(slug: string): Promise<PublicCategory | undefined> {
  const admin = getAdminClient();
  if (!admin) return buildFromSeed().find((c) => c.slug === slug);

  const { data: cats, error: catErr } = await admin
    .from("categories")
    .select(CATEGORY_COLUMNS)
    .order("name", { ascending: true });
  if (catErr) {
    console.error("[catalog] failed to load public catalog:", catErr.message);
    return undefined;
  }
  const category = (cats as CatRow[]).find((c) => slugify(c.name) === slug);
  if (!category) return undefined;

  const tree = (cats as CatRow[]).filter((c) => c.id === category.id || c.parent_id === category.id);
  const { data: prods, error: prodErr } = await admin
    .from("products")
    .select(PRODUCT_COLUMNS)
    .eq("is_active", true)
    .in("category_id", tree.map((c) => c.id))
    .order("name", { ascending: true });
  if (prodErr) {
    console.error("[catalog] failed to load public catalog:", prodErr.message);
    return undefined;
  }
  return group(tree, prods as ProdRow[]).find((c) => c.id === category.id);
}
