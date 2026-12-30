import { useCallback, useRef } from "react";
import Modal from "./Modal";
import PendingPaymentsWorkspace from "./PendingPaymentsWorkspace";

export default function PendingPaymentsModal({ onClose, onAddItems, selectedId, message, currentProfile, isWorker, openProfile, registerShift }) {
  const closeBlockedRef = useRef(false);
  const onCloseBlockedChange = useCallback((busy) => { closeBlockedRef.current = busy; }, []);
  const close = () => { if (!closeBlockedRef.current) onClose?.(); };

  return (
    <div className="pending-modal-scope">
      <Modal title="Отложенные чеки" wide legacyLight={false} onClose={close}>
        <PendingPaymentsWorkspace embedded registerShift={registerShift} key={registerShift.point} onCloseBlockedChange={onCloseBlockedChange}
          currentProfile={currentProfile} isWorker={isWorker} openProfile={openProfile}
          onAddItems={onAddItems} initialSelectedId={selectedId} initialMessage={message}
        />
      </Modal>
    </div>
  );
}
