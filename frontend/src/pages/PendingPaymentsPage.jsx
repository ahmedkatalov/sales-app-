import { useLocation, useSearchParams } from "react-router-dom";
import PendingPaymentsWorkspace from "../components/PendingPaymentsWorkspace";

export default function PendingPaymentsPage({ currentProfile, isWorker, openProfile }) {
  const [params] = useSearchParams();
  const location = useLocation();
  const selectedId = Number(params.get("order")) || null;
  return <PendingPaymentsWorkspace key={selectedId ?? "list"} initialSelectedId={selectedId}
    currentProfile={currentProfile} isWorker={isWorker} openProfile={openProfile}
    initialMessage={location.state?.additionMessage} />;
}
