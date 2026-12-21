#import <AppKit/AppKit.h>

// A URL handler for explicit clicks on rai's Open in Brave link.
// No shell commands, network listener, or background service.
static NSURL *destination(NSString *value) {
    NSURLComponents *request = [NSURLComponents componentsWithString:value];
    if (![request.scheme isEqualToString:@"rai-brave"] || ![request.host isEqualToString:@"open"] ||
        request.user || request.password || request.port || request.fragment ||
        (request.path.length && ![request.path isEqualToString:@"/"]) || request.queryItems.count != 1) return nil;
    NSURLQueryItem *item = request.queryItems.firstObject;
    if (![item.name isEqualToString:@"url"] || !item.value) return nil;
    NSURL *url = [NSURL URLWithString:item.value];
    if (![@[@"http", @"https"] containsObject:url.scheme.lowercaseString] || !url.host.length) return nil;
    return url;
}

@interface RaiBraveDelegate : NSObject <NSApplicationDelegate>
@property NSUInteger pending;
@property BOOL receivedURLs;
@end

@implementation RaiBraveDelegate
- (void)showError:(NSString *)message {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Open in Brave";
    alert.informativeText = message;
    [alert addButtonWithTitle:@"OK"];
    [NSApp activateIgnoringOtherApps:YES];
    [alert runModal];
    [NSApp terminate:nil];
}

- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    self.receivedURLs = YES;
    NSMutableArray<NSURL *> *targets = [NSMutableArray new];
    for (NSURL *request in urls) {
        NSURL *url = destination(request.absoluteString);
        if (url) [targets addObject:url];
    }
    if (!targets.count) { [app terminate:nil]; return; }
    NSURL *brave = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:@"com.brave.Browser"];
    if (!brave) { [self showError:@"Install Brave Browser, then try the link again."]; return; }
    self.pending++;
    NSWorkspaceOpenConfiguration *config = [NSWorkspaceOpenConfiguration configuration];
    config.activates = YES;
    [NSWorkspace.sharedWorkspace openURLs:targets withApplicationAtURL:brave configuration:config
        completionHandler:^(NSRunningApplication *running, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                self.pending--;
                if (error) [self showError:@"Brave could not open this link. Try Copy link on the rai page."];
                else if (!self.pending) [app terminate:nil];
            });
        }];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    // Exit if launched without a URL, such as by double-clicking the app.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (!self.receivedURLs && !self.pending) [NSApp terminate:nil];
    });
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        // Tests use the production parser without launching a browser.
        if (argc == 3 && strcmp(argv[1], "--resolve-url") == 0) {
            NSURL *url = destination([NSString stringWithUTF8String:argv[2]]);
            if (!url) return 1;
            puts(url.absoluteString.UTF8String);
            return 0;
        }
        NSApplication *app = [NSApplication sharedApplication];
        RaiBraveDelegate *delegate = [RaiBraveDelegate new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
