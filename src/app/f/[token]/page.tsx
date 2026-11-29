import type { Metadata } from "next";
import { QuoteSheetClient } from "@/components/public/QuoteSheetClient";

export const metadata: Metadata = {
  title: "Ficha do Serviço · Benittes Oficina Mecânica",
  description: "Consulte sua ficha de serviço da Benittes Oficina Mecânica.",
  robots: { index: false, follow: false },
};

export default async function ShortQuotePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  return <QuoteSheetClient token={token} />;
}
