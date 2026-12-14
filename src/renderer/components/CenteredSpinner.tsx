import { LoaderCircle } from 'lucide-react';
import { useSpinnerWait } from '../hooks/useSpinnerWait';

interface CenteredSpinnerProps {
  testId?: string;
  /** How the wrapper takes its space. A flex child passes `flex-1 min-h-0`. */
  className?: string;
}

/**
 * What a window draws while it waits and its layout is not known yet: one
 * spinner in the middle, and only once the wait has run 200 ms. The wrapper is
 * there from the first commit, so its place and its test id never move, and
 * the spinner appears in it with no fade.
 */
export function CenteredSpinner({ testId, className = 'h-full' }: CenteredSpinnerProps) {
  const waited = useSpinnerWait();
  return (
    <div className={`flex items-center justify-center ${className}`} aria-busy="true" data-testid={testId}>
      {waited && <LoaderCircle size={20} className="animate-spin text-fg-muted" />}
    </div>
  );
}
