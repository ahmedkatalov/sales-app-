import { createPortal } from 'react-dom';
import Modal from './Modal';
export default function NavigationDialog({ title, onClose, busy = false, children }) {
  return createPortal(<div className="shell-dialog"><Modal title={title} legacyLight={false} wide onClose={busy ? undefined : onClose}>{children}</Modal></div>, document.body);
}
