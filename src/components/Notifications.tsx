"use client";

import { useCell, useCtx } from "@/kernel";

export default function Notifications() {
  const ctx = useCtx();
  const notifications = useCell(ctx.ui.notifications);

  if (!notifications.length) {
    return null;
  }

  return (
    <div className="notifications">
      {notifications.map((notification) => (
        <button
          key={notification.id}
          className="notification"
          data-kind={notification.kind}
          onClick={() => ctx.ui.dismiss(notification.id)}
          title="Dismiss"
        >
          {notification.message}
        </button>
      ))}
    </div>
  );
}
