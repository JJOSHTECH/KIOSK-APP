// Startet Node.js (nodejs-mobile) im aufrufenden Thread; kehrt erst zurück, wenn Node endet.
// Nach dem Muster der nodejs-mobile-Beispiele (wie experimente/weg-b-probelauf).
#include <jni.h>
#include <cstring>
#include <cstdlib>
#include <vector>
#include <string>
#include <unistd.h>
#include <pthread.h>
#include <android/log.h>
#include "node.h"

static int rohr[2];
static void *weiterleiten(void *) {
    char buf[2048];
    ssize_t n;
    while ((n = read(rohr[0], buf, sizeof buf - 1)) > 0) {
        if (buf[n - 1] == '\n') --n;
        buf[n] = 0;
        __android_log_write(ANDROID_LOG_INFO, "KIOSK-SERVER", buf);
    }
    return nullptr;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_kiosk_server_LocalServer_startNode(JNIEnv *env, jobject, jobjectArray argumente) {
    setvbuf(stdout, nullptr, _IONBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    if (pipe(rohr) == 0) {
        dup2(rohr[1], 1);
        dup2(rohr[1], 2);
        pthread_t t;
        pthread_create(&t, nullptr, weiterleiten, nullptr);
        pthread_detach(t);
    }
    // node::Start erwartet alle Argumente in einem zusammenhängenden Speicherblock
    jsize anzahl = env->GetArrayLength(argumente);
    std::vector<std::string> teile;
    size_t groesse = 0;
    for (jsize i = 0; i < anzahl; i++) {
        auto js = (jstring) env->GetObjectArrayElement(argumente, i);
        const char *c = env->GetStringUTFChars(js, nullptr);
        teile.emplace_back(c);
        env->ReleaseStringUTFChars(js, c);
        groesse += teile.back().size() + 1;
    }
    char *block = (char *) calloc(groesse, 1);
    std::vector<char *> argv;
    char *pos = block;
    for (auto &t : teile) {
        memcpy(pos, t.c_str(), t.size());
        argv.push_back(pos);
        pos += t.size() + 1;
    }
    return node::Start((int) argv.size(), argv.data());
}
