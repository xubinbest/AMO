// The resident Host runs as Node, not in Electron's main process. Only the operation and
// the AMO entry name travel on argv. Passwords go over private pipes in both directions.
#import <Foundation/Foundation.h>
#import <Security/Security.h>

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc != 3) return 2;
    NSString *op = @(argv[1]);
    NSDictionary *query = @{
      (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
      (__bridge id)kSecAttrService: @"AMO Studio",
      (__bridge id)kSecAttrAccount: @(argv[2]),
    };
    OSStatus status;
    if ([op isEqualToString:@"read"]) {
      NSMutableDictionary *read = query.mutableCopy;
      read[(__bridge id)kSecReturnData] = @YES;
      read[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
      CFTypeRef result = NULL;
      status = SecItemCopyMatching((__bridge CFDictionaryRef)read, &result);
      if (status == errSecItemNotFound) return 3;
      if (status == errSecSuccess) {
        NSData *data = CFBridgingRelease(result);
        [NSFileHandle.fileHandleWithStandardOutput writeData:data];
      }
    } else if ([op isEqualToString:@"write"]) {
      NSData *data = NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
      if (!data.length) return 2;
      NSDictionary *attrs = @{ (__bridge id)kSecValueData: data };
      // Never delete the old key first: a cancelled update must leave it intact.
      status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)attrs);
      if (status == errSecItemNotFound) {
        NSMutableDictionary *item = query.mutableCopy;
        [item addEntriesFromDictionary:attrs];
        status = SecItemAdd((__bridge CFDictionaryRef)item, NULL);
      }
    } else if ([op isEqualToString:@"remove"]) {
      status = SecItemDelete((__bridge CFDictionaryRef)query);
      if (status == errSecItemNotFound) return 0;
    } else return 2;
    if (status == errSecSuccess) return 0;
    fprintf(stderr, "%d\n", (int)status);
    return 1;
  }
}
