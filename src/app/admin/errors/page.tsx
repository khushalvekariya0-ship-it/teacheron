import type { Metadata } from "next";
import { Suspense } from "react";
import { PageSkeleton } from "@/components/ui/Skeleton";
import { ErrorsView } from "@/components/admin/ErrorsView";

export const metadata: Metadata = { title: "Site errors" };

export default function AdminErrorsPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <ErrorsView />
    </Suspense>
  );
}
