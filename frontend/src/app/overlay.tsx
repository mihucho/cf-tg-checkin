import { useAppState } from "@/app/store";
import { closeModal } from "@/app/feedback";
import { AppDialog } from "@/components/ui/dialog";

export function DialogHost() {
  const modal = useAppState((state) => state.modal);
  if (!modal) return null;
  return (
    <AppDialog
      key={modal.id}
      open
      title={modal.title}
      size={modal.size}
      footer={modal.footer}
      showCloseButton={modal.showCloseButton}
      headerExtra={modal.headerExtra}
      onClose={() => closeModal()}
    >
      {modal.body}
    </AppDialog>
  );
}
