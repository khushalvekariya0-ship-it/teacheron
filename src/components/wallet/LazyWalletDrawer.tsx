"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { LoadGuard } from "@/components/ui/LoadGuard";

/*
 * The wallet drawer (balance, top-ups and history: ./WalletDrawer.tsx) loads the first time it opens rather
 * than with every page: the navbar, the home page and tutor profiles offer it.
 */
const Drawer = dynamic(() => import("./WalletDrawer").then((m) => m.WalletDrawer), { ssr: false });

export function WalletDrawer(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  // Mounted from the first open on, so it can animate closed.
  const [wanted, setWanted] = React.useState(false);
  if (props.open && !wanted) setWanted(true);
  return wanted ? (
    <LoadGuard open={props.open} onFail={() => props.onOpenChange(false)} title="Couldn't open your wallet.">
      <Drawer {...props} />
    </LoadGuard>
  ) : null;
}
