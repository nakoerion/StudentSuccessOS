import { getTranslations } from "next-intl/server";

import { Skeleton } from "../../../../../components/page";

export default async function Loading() {
  const t = await getTranslations("assignments");
  return (
    <div className="flex flex-col gap-6" role="status" aria-label={t("loading")}>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-8 w-72 max-w-full" />
        <Skeleton className="h-4 w-48" />
      </div>
      <Skeleton className="h-40 w-full" />
    </div>
  );
}
