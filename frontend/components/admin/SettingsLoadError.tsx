"use client";

import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/console";

interface SettingsLoadErrorProps {
  message: string;
  onRetry: () => void;
}

/**
 * Shown instead of a settings form that could not be loaded: a form filled with defaults
 * would overwrite the saved settings when the admin presses Save.
 */
export function SettingsLoadError({ message, onRetry }: SettingsLoadErrorProps) {
  return (
    <Notice
      tone="danger"
      title="These settings could not be loaded"
      action={
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {message}
    </Notice>
  );
}
