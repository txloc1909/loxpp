#include "object.h"
#include "objects.h"
#include "table.h"
#include "exec_objects.h"
#include "runtime.h"

#include <algorithm>
#include <cstdint>
#include <string>

std::string stringifyObj(Obj* obj) {
    static thread_local int s_depth = 0;

    struct DepthGuard {
        DepthGuard() { s_depth++; }
        ~DepthGuard() { s_depth--; }
    } guard;

    if (s_depth > kMaxStringifyDepth) {
        nativeRuntimeError("Value nesting is too deep.");
        return "...";
    }

    switch (obj->type) {
    case ObjType::STRING: {
        const auto& s = asObjString(obj)->chars;
        return {s.data(), s.size()};
    }
    case ObjType::FUNCTION: {
        auto* fn = asObjFunction(obj);
        if (fn->name == nullptr) {
            return "<script>";
        }
        return "<fn " +
               std::string(fn->name->chars.data(), fn->name->chars.size()) +
               ">";
    }
    case ObjType::NATIVE:
        return "<native fn>";
    case ObjType::CLOSURE: {
        auto* fn = static_cast<ObjClosure*>(obj)->function;
        if (fn->name == nullptr) {
            return "<script>";
        }
        return "<fn " +
               std::string(fn->name->chars.data(), fn->name->chars.size()) +
               ">";
    }
    case ObjType::UPVALUE:
        return "<upvalue>";
    case ObjType::CLASS: {
        auto* klass = static_cast<ObjClass*>(obj);
        return std::string(klass->name->chars.data(),
                           klass->name->chars.size());
    }
    case ObjType::INSTANCE: {
        auto* inst = static_cast<ObjInstance*>(obj);
        // Only a canonical stringify (print/str, or the report of a thrown
        // non-Error value) dispatches __str__, signalled by the depth-guard
        // flag. An internal stringify — the disassembler, the debug trace's
        // stack dump — has no active Runtime or no canonical flag and keeps
        // the default form.
        if (Runtime* rt = getActiveRuntime();
            rt != nullptr && rt->canonicalStringifyActive()) {
            return rt->stringifyInstanceStr(inst);
        }
        return std::string(inst->klass->name->chars.data(),
                           inst->klass->name->chars.size()) +
               " instance";
    }
    case ObjType::BOUND_METHOD: {
        auto* bm = static_cast<ObjBoundMethod*>(obj);
        auto* fn = bm->method->function;
        return "<fn " +
               std::string(fn->name->chars.data(), fn->name->chars.size()) +
               ">";
    }
    case ObjType::FILE:
        return "<file>";
    case ObjType::SOCKET:
        return "<socket>";
    case ObjType::SERVER:
        return "<server>";
    case ObjType::PROCESS:
        return "<process>";
    case ObjType::COROUTINE:
        return "<coroutine>";
    case ObjType::TASK:
        return "<task>";
    case ObjType::ITERATOR:
        return "<iterator>";
    case ObjType::LIST: {
        auto* list = static_cast<ObjList*>(obj);
        std::string result = "[";
        for (size_t i = 0; i < list->elements().size(); i++) {
            if (i > 0) {
                result += ", ";
            }
            result += stringify(list->elements()[i]);
        }
        result += "]";
        return result;
    }
    case ObjType::MAP: {
        // The __str__ of a key or of a value can change this Map, and an
        // insert can rehash it into a new buffer. So the walk holds no
        // reference into the buckets across a stringify: it reads bucket i
        // again for each step, and after a key is rendered it finds the
        // entry again by the bits of the key, which reads no object.
        const ObjMap::Entries& t = static_cast<ObjMap*>(obj)->entries();
        std::string result = "{";
        bool first = true;
        for (int i = 0; i < t.capacity(); ++i) {
            const MapEntry* e = t.entryAt(i);
            if (e->state != MapSlot::OCCUPIED) {
                continue;
            }
            const Value key = e->key;
            const std::uint32_t hash = e->hash;
            if (!first) {
                result += ", ";
            }
            first = false;
            result += stringify(key);
            result += ": ";
            const MapEntry* now = t.find(hash, [&key](const MapEntry& s) {
                return s.key.bits == key.bits;
            });
            result += stringify(now != nullptr ? now->value : Value{Nil{}});
        }
        result += "}";
        return result;
    }
    case ObjType::ENUM_CTOR: {
        auto* ctor = asObjEnumCtor(obj);
        return "<ctor " +
               std::string(ctor->enumName->chars.data(),
                           ctor->enumName->chars.size()) +
               "::" +
               std::string(ctor->ctorName->chars.data(),
                           ctor->ctorName->chars.size()) +
               ">";
    }
    case ObjType::ENUM: {
        auto* e = asObjEnum(obj);
        std::string s(e->ctor->enumName->chars.data(),
                      e->ctor->enumName->chars.size());
        s += "::";
        s += std::string(e->ctor->ctorName->chars.data(),
                         e->ctor->ctorName->chars.size());
        if (!e->fields().empty()) {
            s += "(";
            bool first = true;
            for (auto& f : e->fields()) {
                if (!first) {
                    s += ", ";
                }
                first = false;
                s += stringify(f);
            }
            s += ")";
        }
        return s;
    }
    case ObjType::BOUND_NATIVE:
        return "<native fn>";
    case ObjType::ERROR: {
        auto* err = asObjError(obj);
        // Format: kind: message (per spec/03-types.md)
        std::string result(err->kind->chars.data(), err->kind->chars.size());
        result += ": ";
        result +=
            std::string(err->message->chars.data(), err->message->chars.size());
        return result;
    }
    case ObjType::DEFERRED_CALL:
        // Deferred calls are internal VM details and should never be
        // user-visible. This is a defensive stringification only.
        return "<deferred-call>";
    case ObjType::INT:
        // stringify() prints an Int before it reaches this switch, by value.
        // Reaching here would print an address, so render the value instead.
        return std::to_string(static_cast<ObjInt*>(obj)->value);
    }
    return "<obj>";
}
