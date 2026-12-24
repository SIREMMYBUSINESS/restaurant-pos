package com.siremmybusiness.restaurantpos;

/** Route contract mirrored from hub/http-server.ts. */
public final class LocalHubApiContract {
 public static final String HEALTH="/health";
 public static final String PAIR_EXCHANGE="/v1/pair/exchange";
 public static final String DEVICE_ROTATE="/v1/devices/me/rotate";
 public static final String DEVICE_REVOKE_PREFIX="/v1/devices/";
 public static final String KITCHEN_TICKETS="/v1/kitchen/tickets";
 public static final String KITCHEN_RECONCILE="/v1/kitchen/reconcile";
 public static final String TICKET_EVENTS_SUFFIX="/events";
 public static final String TICKET_STATUS_SUFFIX="/status";
 private LocalHubApiContract(){}
}
