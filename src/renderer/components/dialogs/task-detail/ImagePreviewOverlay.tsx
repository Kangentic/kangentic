import { X } from 'lucide-react';
import { useBackdropPress } from '../../../utils/backdrop-press';

interface ImagePreviewOverlayProps {
  url: string;
  filename: string;
  onClose: () => void;
}

/** An image attachment at full size. A click anywhere but the image closes it. */
export function ImagePreviewOverlay({ url, filename, onClose }: ImagePreviewOverlayProps) {
  const backdropPress = useBackdropPress(onClose);
  return (
    <div
      className="fixed inset-0 bg-black/80 flex flex-col items-center justify-center z-[60] overlay-backdrop-in"
      data-testid="attachment-preview-overlay"
      {...backdropPress}
    >
      <button
        type="button"
        className="absolute top-4 right-4 p-2 text-fg-muted hover:text-fg-secondary transition-colors"
        onClick={onClose}
      >
        <X size={24} />
      </button>
      <img
        src={url}
        alt={filename}
        className="max-w-[90vw] max-h-[85vh] object-contain"
      />
      {/* Click-through, so a click on the name lands on the backdrop and closes too. */}
      <p className="pointer-events-none mt-2 text-sm text-fg-muted">{filename}</p>
    </div>
  );
}
