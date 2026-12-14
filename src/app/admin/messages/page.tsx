import type { Metadata } from "next";
import { Suspense } from "react";
import { PageSkeleton } from "@/components/ui/Skeleton";
import { MessagesView } from "@/components/admin/MessagesView";

export const metadata: Metadata = { title: "Messages" };

export default function AdminMessagesPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <MessagesView />
    </Suspense>
  );
}
