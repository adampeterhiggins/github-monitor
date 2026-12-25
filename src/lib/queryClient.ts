import { QueryClient } from "@tanstack/react-query";

/** One cache for the whole app. Exported so work outside React can refresh the pages. */
export const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } },
});
