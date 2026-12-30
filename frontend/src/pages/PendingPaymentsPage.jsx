import { useLocation, useSearchParams } from "react-router-dom";
import PendingPaymentsWorkspace from "../components/PendingPaymentsWorkspace";
import useCashShift from "../hooks/useCashShift";

export default function PendingPaymentsPage({ currentProfile, isWorker, openProfile }) {
  const [params] = useSearchParams();
  const location = useLocation();
  const registerShift = useCashShift();
  const selectedId = Number(params.get("order")) || null;
  return <PendingPaymentsWorkspace key={[registerShift.point, selectedId ?? "list"].join(":")} initialSelectedId={selectedId}
    registerShift={registerShift}
    currentProfile={currentProfile} isWorker={isWorker} openProfile={openProfile}
    initialMessage={location.state?.additionMessage} />;
}
