// Run inside Electron's main process. A separate helper would query its own bundle.
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

static void deliver(napi_env env, napi_value callback, void *context, void *data) {
  if (!env || !callback) return;
  napi_value result, receiver;
  napi_create_string_utf8(env, (const char *)data, NAPI_AUTO_LENGTH, &result);
  napi_get_undefined(env, &receiver);
  napi_call_function(env, receiver, callback, 1, &result, NULL);
}

static napi_value permission(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], name;
  bool request = false;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  napi_create_string_utf8(env, "notificationPermission", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function callback;
  if (argc != 2 || napi_get_value_bool(env, args[0], &request) != napi_ok ||
      napi_create_threadsafe_function(env, args[1], NULL, name, 0, 1, NULL, NULL,
                                      NULL, deliver, &callback) != napi_ok) {
    napi_throw_error(env, NULL, "Cannot query notification permission");
    return NULL;
  }
  napi_unref_threadsafe_function(env, callback);
  void (^finish)(const char *) = ^(const char *state) {
    if (napi_call_threadsafe_function(callback, (void *)state, napi_tsfn_nonblocking) != napi_closing)
      napi_release_threadsafe_function(callback, napi_tsfn_release);
  };
  @try {
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    if (request) {
      [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
                            completionHandler:^(BOOL granted, NSError *error) {
        finish(error ? "unknown" : granted ? "granted" : "denied");
      }];
    } else {
      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        switch (settings.authorizationStatus) {
          case UNAuthorizationStatusAuthorized: finish("granted"); break;
          case UNAuthorizationStatusDenied: finish("denied"); break;
          case UNAuthorizationStatusNotDetermined: finish("default"); break;
          default: finish("unknown"); break;
        }
      }];
    }
  } @catch (NSException *exception) {
    finish("unknown");
  }
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "permission", NAPI_AUTO_LENGTH, permission, NULL, &fn);
  return fn;
}
