// Only a check the person starts opens a connection. Never send an MCP request or credentials.
#import <AppKit/AppKit.h>
#import <Network/Network.h>
#include <errno.h>

static void finish(const char *result) {
  puts(result);
  exit(0);
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc == 2 && !strcmp(argv[1], "copies")) {
      // Launch Services knows about installed copies, not stale entries in System Settings.
      NSMutableArray *paths = [NSMutableArray array];
      for (NSURL *url in [NSWorkspace.sharedWorkspace URLsForApplicationsWithBundleIdentifier:@"local.amo.studio"]) {
        if (url.isFileURL && [url checkResourceIsReachableAndReturnError:nil]) [paths addObject:url.path];
      }
      NSData *data = [NSJSONSerialization dataWithJSONObject:paths options:0 error:nil];
      [NSFileHandle.fileHandleWithStandardOutput writeData:data];
      return 0;
    }
    if (argc != 3) return 2;
    // Use the resolved address. A hostname can leave currentPath describing just the DNS route.
    nw_endpoint_t endpoint = nw_endpoint_create_host(argv[1], argv[2]);
    nw_parameters_t params = nw_parameters_create_secure_tcp(NW_PARAMETERS_DISABLE_PROTOCOL, NW_PARAMETERS_DEFAULT_CONFIGURATION);
    nw_connection_t connection = nw_connection_create(endpoint, params);
    nw_connection_set_queue(connection, dispatch_get_main_queue());
    nw_connection_set_state_changed_handler(connection, ^(nw_connection_state_t state, nw_error_t error) {
      if (state == nw_connection_state_ready) finish("connected");
      if (state != nw_connection_state_waiting && state != nw_connection_state_failed) return;
      nw_path_t path = nw_connection_copy_current_path(connection);
      if (path && nw_path_get_unsatisfied_reason(path) == nw_path_unsatisfied_reason_local_network_denied) finish("denied");
      if (error && nw_error_get_error_domain(error) == nw_error_domain_posix) {
        if (nw_error_get_error_code(error) == ECONNREFUSED) finish("refused");
        if (nw_error_get_error_code(error) == ETIMEDOUT) finish("timeout");
      }
      finish("unreachable");
    });
    nw_connection_start(connection);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ finish("timeout"); });
    dispatch_main();
  }
}
