import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { adminPending } from "@/components/admin/pending";
import { ArticleEditor } from "@/components/admin/editor";
import { adminEditorData } from "@/content/admin-api";

export const Route = createFileRoute("/admin/articles/$id")({
  ...adminPending,
  loader: async ({ params }) => {
    const data = await adminEditorData({ data: { id: params.id } });
    if (!data.article) throw notFound();
    // t173: special articles have their own editor (R2-backed body).
    if (data.article.articleType === "special") throw redirect({ to: "/admin/special/$id", params: { id: params.id } });
    return data;
  },
  component: EditPiece,
});

function EditPiece() {
  const data = Route.useLoaderData();
  if (!data.article) return null;
  return (
    <ArticleEditor key={`${data.article.id}-${data.article.updatedAt}`} article={data.article} categories={data.categories} tags={data.tags} media={data.media} />
  );
}
