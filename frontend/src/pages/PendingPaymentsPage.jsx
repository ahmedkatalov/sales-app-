import { useLocation, useSearchParams } from "react-router-dom";
import PendingPaymentsWorkspace from "../components/PendingPaymentsWorkspace";

export default function PendingPaymentsPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const selectedId = Number(params.get("order")) || null;
  return <PendingPaymentsWorkspace key={selectedId ?? "list"} initialSelectedId={selectedId}
    initialMessage={location.state?.additionMessage} />;
}
