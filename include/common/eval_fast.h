#pragma once

#include "common/eval.h"
#include <cstdint>
#include <functional>

namespace mtce
{
    struct fast_tracing_config
    {
        std::function<void(std::uint64_t, std::uint64_t, bool)> trace_stats;
    };

    auto evaluate_fast(const eval_config& config, const fast_tracing_config& trace = {}) -> eval_result;
} // namespace mtce
