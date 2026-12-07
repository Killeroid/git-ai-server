import { HomeRedirect } from "@/components/HomeRedirect";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

// `/me` goes to `/o/{home}/me`, keeping the query: `git-ai personal-dashboard` opens `/me` (IDN-036, 05 section 2.6)
// and the GitHub link callback returns to `/me?github=...` (T27).
export default async function MePage({ searchParams }: Props) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v !== undefined) {
        query.append(key, v);
      }
    }
  }
  const search = query.size > 0 ? `?${query.toString()}` : "";
  return <HomeRedirect suffix="/me" search={search} />;
}
